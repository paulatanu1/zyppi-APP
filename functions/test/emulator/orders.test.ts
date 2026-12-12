import { Timestamp } from "firebase-admin/firestore";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/shared/firebase";
import { recordFailedDelivery } from "../../src/admin/customers";
import {
  riderArrived,
  riderCannotDeliver,
  riderDeliver,
  riderReportStaleStep,
  riderReturnedToStore,
} from "../../src/dispatch/delivery";
import { updateOrderStatus } from "../../src/admin/orders";
import { placeOrder } from "../../src/orders/place_order";
import { clearFeaturesCache } from "../../src/shared/features";
import { MAX_CART_LINES, OrderError, TOO_MANY_CART_LINES, placeOrderInTx, quoteOrder } from "../../src/orders/quote";
import { placePaidOrder } from "../../src/payments/place_paid_order";
import { SLOT, STORE_A, STORE_B, UID, params, resetData } from "./fixtures";

const quote = (p = params()) => db.runTransaction((tx) => quoteOrder(tx, p as never));
const place = (p = params()) =>
  db.runTransaction((tx) =>
    placeOrderInTx(tx, p as never, { status: "pending", providerReference: null }),
  );
const stockOf = async (store: string, variant: string) =>
  (await db.doc(`inventory/${store}_${variant}`).get()).get("quantity");

async function intent(id: string, amountPaise: number, couponCode: string | null = null) {
  await db.doc(`paymentIntents/${id}`).set({
    userId: UID, amountPaise, paymentMethod: "UPI", addressId: "home",
    deliverySlotId: "slot-1", couponCode, tipPaise: 0, status: "created", orderId: null,
  });
}

/** A signed-in customer's / rider's callable request (App Check present). */
const call = (uid: string, data: Record<string, unknown>) =>
  ({ auth: { uid, token: { firebase: { sign_in_provider: "phone" } } }, app: { appId: "test" }, data, rawRequest: {} }) as never;

/** An open order of the customer's, as the cap query sees it. */
const openOrder = (id: string, status = "placed", method = "Cash on delivery") =>
  db.doc(`orders/${id}`).set({ userId: UID, status, payment: { method } });

describe("quoteOrder", () => {
  beforeEach(() => resetData());

  it("refuses a cart with more lines than an order can have", async () => {
    const b = db.batch();
    for (let i = 0; i <= MAX_CART_LINES; i++) {
      b.set(db.doc(`users/${UID}/cart/junk-${i}`), { productId: "p-milk", quantity: 1 });
    }
    await b.commit();
    await expect(quote()).rejects.toThrow(new OrderError(TOO_MANY_CART_LINES));
  });

  it("prices the cart with the handling fee and tip", async () => {
    const q = await quote(params({ tipPaise: 2000 }));
    expect(q.itemTotalPaise).toBe(12800);
    expect(q.totalPaise).toBe(12800 + 500 + 2000);
  });

  it("applies a coupon only above its minimum", async () => {
    expect((await quote(params({ couponCode: "zyppi50" }))).discountPaise).toBe(0);
    await resetData({ "v-rice": 1 });
    const q = await quote(params({ couponCode: "zyppi50" }));
    expect(q.discountPaise).toBe(5000);
    expect(q.totalPaise).toBe(68000 + 500 - 5000);
  });

  it("charges delivery below the free-delivery threshold only", async () => {
    await db.doc("config/delivery").set({ feePaise: 2500, freeAbovePaise: 49900, minOrderPaise: 0 });
    const below = await quote();
    expect(below.deliveryFeePaise).toBe(2500);
    expect(below.totalPaise).toBe(12800 + 2500 + 500);
    await resetData({ "v-rice": 1 });
    await db.doc("config/delivery").set({ feePaise: 2500, freeAbovePaise: 49900, minOrderPaise: 0 });
    expect((await quote()).deliveryFeePaise).toBe(0);
  });

  it("rejects an order below the minimum", async () => {
    await db.doc("config/delivery").set({ feePaise: 0, freeAbovePaise: 0, minOrderPaise: 20000 });
    await expect(quote()).rejects.toThrow("MIN_ORDER_NOT_MET:20000");
  });

  it("delivers free with no minimum when config/delivery is missing", async () => {
    const q = await quote();
    expect(q.deliveryFeePaise).toBe(0);
  });

  it("rejects an address outside every service area", async () => {
    await expect(quote(params({ addressId: "far" }))).rejects.toThrow(
      "Address not found or not serviceable",
    );
  });

  it("orders from a seller's shop outside its hours while the seller is Online", async () => {
    const area = (await db.doc(`stores/${STORE_A}`).get()).get("serviceAreaId") as string;
    const offerId = `sujoy_${area}_v-milk`;
    const line = { productId: "p-milk", variantId: "v-milk", sellerId: "sujoy", serviceAreaId: area };
    const shop = db.doc("stores/seller_sujoy");
    const seller = db.doc("sellers/sujoy");
    await resetData({});
    await shop.set({ name: "Sujoy", sellerId: "sujoy", serviceAreaId: area, isActive: true, hours: { open: "08:00", close: "00:05" } });
    await seller.set({ shopName: "Sujoy", status: "approved", model: "supply", fulfilment: "seller_shop", isOnline: true });
    await db.doc(`offers/${offerId}`).set(line);
    await db.doc(`listings/${offerId}`).set({ ...line, model: "supply", sellerPricePaise: 2000, zyppiPricePaise: 2000, isActive: true });
    await db.doc("inventory/seller_sujoy_sujoy_v-milk").set({ ...line, storeId: "seller_sujoy", quantity: 32 });
    await db.doc(`users/${UID}/cart/${offerId}`).set({ productId: "p-milk", variantId: "v-milk", offerId, quantity: 2 });
    const late = params({ openAt: new Date("2026-12-02T19:10:00Z") } as never); // 00:40 IST

    const q = await quote(late);
    expect(q.lines[0].allocations.map((x) => [x.storeId, x.take])).toEqual([["seller_sujoy", 2]]);

    // Offline (a seller whose stock also sells from Zyppi's stores): the
    // shop's hours apply, and the refusal says closed, not out of stock.
    await seller.update({ isOnline: false, fulfilment: "zyppi_store" });
    await expect(quote(late)).rejects.toThrow("STORES_CLOSED");

    await Promise.all([shop.delete(), seller.delete(), db.doc(`offers/${offerId}`).delete(), db.doc(`listings/${offerId}`).delete()]);
  });

  it("rejects too little stock across the area's stores", async () => {
    // 5 is within the per-item limit; the two stores hold 3 + 1 = 4.
    await resetData({ "v-milk": 5 });
    await db.doc(`inventory/${STORE_B}_v-milk`).set({ quantity: 1 });
    await expect(quote()).rejects.toThrow("Insufficient stock for Toned Milk");
  });

  it("rejects more than 5 of an item before checking stock", async () => {
    await resetData({ "v-milk": 6 });
    await expect(quote()).rejects.toThrow("MAX_PER_ITEM:5:Toned Milk");
  });

  it("rejects an empty cart and a tip over the cap", async () => {
    await expect(quote(params({ tipPaise: 10001 }))).rejects.toThrow("Invalid tip");
    await resetData({});
    await expect(quote()).rejects.toThrow("Cart is empty");
  });
});

describe("placeOrderInTx", () => {
  beforeEach(() => resetData({ "v-milk": 4 }));

  it("creates the order, spreads stock across stores and empties the cart", async () => {
    const orderId = await place();
    const order = (await db.doc(`orders/${orderId}`).get()).data()!;
    expect(order.userId).toBe(UID);
    expect(order.status).toBe("placed");
    expect(order.totalPaise).toBe(4 * 6400 + 500);
    expect(order.items[0]).toMatchObject({ variantId: "v-milk", quantity: 4, unit: "1 L" });
    expect(order.addressText).toBe("12 Station Rd, Ward 5, Purulia, 723101");
    expect(order.address).toMatchObject({ label: "Home", postalCode: "723101", landmark: null });

    // 3 from the fuller store, 1 from the other.
    expect(await stockOf(STORE_A, "v-milk")).toBe(0);
    expect(await stockOf(STORE_B, "v-milk")).toBe(1);
    expect((await db.collection(`users/${UID}/cart`).get()).empty).toBe(true);
    expect((await db.collection(`orders/${orderId}/events`).get()).docs[0].get("status")).toBe("placed");
  });

  it("rolls back everything when the order can't be placed", async () => {
    await db.doc("products/p-milk").update({ isActive: false });
    await expect(place()).rejects.toBeInstanceOf(OrderError);
    expect(await stockOf(STORE_A, "v-milk")).toBe(3);
    expect((await db.collection(`users/${UID}/cart`).get()).size).toBe(1);
  });
});

describe("placePaidOrder", () => {
  beforeEach(() => resetData());

  it("creates the order once and is idempotent", async () => {
    await intent("m1", 2 * 6400 + 500);
    const first = await placePaidOrder("m1", "T1", 2 * 6400 + 500);
    expect(first).toBeTruthy();
    expect(await placePaidOrder("m1", "T1", 2 * 6400 + 500)).toBe(first);
    expect((await db.collection("orders").get()).size).toBe(1);
    const order = (await db.doc(`orders/${first}`).get()).data()!;
    expect(order.payment).toMatchObject({ status: "succeeded", providerReference: "T1" });
    expect((await db.doc("paymentIntents/m1").get()).get("status")).toBe("completed");
  });

  it("sends an amount mismatch to review without creating an order", async () => {
    await intent("m2", 13300);
    expect(await placePaidOrder("m2", "T2", 100)).toBeNull();
    const i = (await db.doc("paymentIntents/m2").get()).data()!;
    expect(i.status).toBe("needs_review");
    expect(i.failureReason).toBe("Paid amount differs from quote");
    expect((await db.collection("orders").get()).empty).toBe(true);
  });

  it("sends a paid-but-unplaceable order to review", async () => {
    await intent("m3", 13300);
    await db.doc(`inventory/${STORE_A}_v-milk`).update({ quantity: 0 });
    await db.doc(`inventory/${STORE_B}_v-milk`).update({ quantity: 0 });
    expect(await placePaidOrder("m3", "T3", 13300)).toBeNull();
    expect((await db.doc("paymentIntents/m3").get()).get("failureReason")).toBe(
      "Insufficient stock for Toned Milk",
    );
  });

  it("refuses to reuse one payment for a second order", async () => {
    await intent("m4", 13300);
    expect(await placePaidOrder("m4", "T4", 13300)).toBeTruthy();
    await resetData();
    await intent("m5", 13300);
    await db.doc("paymentReferences/T4").set({ merchantOrderId: "m4" });
    expect(await placePaidOrder("m5", "T4", 13300)).toBeNull();
    expect((await db.doc("paymentIntents/m5").get()).get("status")).toBe("needs_review");
  });
});

describe("concurrency", () => {
  beforeEach(() => resetData({ "v-milk": 5 }));

  it("two customers racing for the last units: exactly one order, stock never negative", async () => {
    // A second customer with the same cart (all 5 milk across both stores).
    const other = "user-2";
    const home = (await db.doc(`users/${UID}/addresses/home`).get()).data()!;
    await db.doc(`users/${other}/addresses/home`).set(home);
    await db.doc(`users/${other}/cart/v-milk`).set({ productId: "p-milk", quantity: 5 });
    const results = await Promise.allSettled([place(), place(params({ uid: other }))]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason).toBeInstanceOf(OrderError);
    expect([await stockOf(STORE_A, "v-milk"), await stockOf(STORE_B, "v-milk")]).toEqual([0, 0]);
    expect((await db.collection("orders").get()).size).toBe(1);
  });
});

describe("cash-on-delivery limits (audit C-4)", () => {
  beforeEach(async () => {
    await resetData();
    clearFeaturesCache();
    await db.doc(`users/${UID}`).set({ phone: "9800000000", walletPaise: 100_000 });
  });

  const order = (paymentMethod: string) =>
    (placeOrder as unknown as { run: (r: never) => Promise<{ orderId: string }> }).run(
      call(UID, { addressId: "home", deliverySlotId: SLOT, paymentMethod }),
    );

  it("refuses a third open cash order", async () => {
    await openOrder("o1");
    expect((await order("Cash on delivery")).orderId).toBeTruthy(); // the second open one
    await resetData();
    await db.doc(`users/${UID}`).set({ phone: "9800000000" });
    await openOrder("o1");
    await openOrder("o2", "out_for_delivery");
    await expect(order("Cash on delivery")).rejects.toThrow("TOO_MANY_OPEN_ORDERS");
  });

  it("only open cash orders count: 2 open wallet orders + cash goes through", async () => {
    await openOrder("o1", "placed", "Wallet");
    await openOrder("o2", "out_for_delivery", "UPI");
    expect((await order("Cash on delivery")).orderId).toBeTruthy();
  });

  it("still takes a wallet order with two open", async () => {
    await openOrder("o1");
    await openOrder("o2", "packed");
    const { orderId } = await order("Wallet");
    expect((await db.doc(`orders/${orderId}`).get()).get("walletPaise")).toBe(2 * 6400 + 500);
  });

  it("delivered and cancelled orders don't count", async () => {
    await openOrder("o1", "delivered");
    await openOrder("o2", "cancelled");
    await openOrder("o3");
    expect((await order("Cash on delivery")).orderId).toBeTruthy();
  });

  it("turns cash on delivery off after 2 failed deliveries in 30 days; wallet still works", async () => {
    await recordFailedDelivery(UID);
    expect((await order("Cash on delivery")).orderId).toBeTruthy();
    await resetData();
    await db.doc(`users/${UID}`).set({
      phone: "9800000000",
      walletPaise: 100_000,
      failedDeliveries: [Timestamp.fromMillis(Date.now() - 31 * 86_400_000), Timestamp.fromMillis(Date.now() - 60_000)],
    });
    await recordFailedDelivery(UID);
    expect((await db.doc(`users/${UID}`).get()).get("failedDeliveries")).toHaveLength(2);
    await expect(order("Cash on delivery")).rejects.toThrow("COD_UNAVAILABLE");
    expect((await order("Wallet")).orderId).toBeTruthy();
  });
});

describe("rider at the drop and back at the store (audit D-3, C-4)", () => {
  const RIDER = "rider-1";
  const near = { lat: 23.333, lng: 86.362 }; // the fixture's home address
  const far = { lat: 23.3424, lng: 86.362 }; // ~1 km north

  beforeEach(async () => {
    await resetData();
    await db.doc(`users/${UID}`).set({ phone: "9800000000" });
  });

  async function onTheWay(stage = "picked_up") {
    const id = await place();
    await db.doc(`orders/${id}`).update({ riderId: RIDER, status: "out_for_delivery", riderStage: stage });
    return id;
  }
  const at = (p: { lat: number; lng: number }, posAgoMs = 10_000) =>
    db.doc(`riders/${RIDER}`).set({
      status: "approved",
      presence: {
        online: true,
        activeOrderId: null,
        ...p,
        at: Timestamp.now(),
        posAt: Timestamp.fromMillis(Date.now() - posAgoMs),
      },
    });
  const run = (fn: unknown, data: Record<string, unknown>) =>
    (fn as { run: (r: never) => Promise<unknown> }).run(call(RIDER, data));

  it("arrived far: rider moves on, no door wait; then near: the wait starts", async () => {
    const id = await onTheWay();
    await at(far);
    const farRes = (await run(riderArrived, { orderId: id })) as Record<string, unknown>;
    expect(farRes.waitStarted).toBe(false);
    expect(farRes.distanceM as number).toBeGreaterThan(300);
    let o = (await db.doc(`orders/${id}`).get()).data()!;
    expect(o.riderStage).toBe("at_customer");
    expect(o.riderArrivedAt).toBeUndefined();
    expect(o.arrivedFar.distanceM).toBeGreaterThan(300);
    await at(near);
    expect(await run(riderArrived, { orderId: id })).toEqual({ ok: true, waitStarted: true, distanceM: null });
    o = (await db.doc(`orders/${id}`).get()).data()!;
    expect(o.riderArrivedAt).toBeInstanceOf(Timestamp);
    // Near now: the far flag is gone for ops.
    expect(o.arrivedFar).toBeUndefined();
  });

  it("a stale position (fresh heartbeat only) doesn't count as arrived", async () => {
    const id = await onTheWay();
    await at(near, 10 * 60_000);
    expect(await run(riderArrived, { orderId: id })).toEqual({ ok: true, waitStarted: false, distanceM: null });
    const o = (await db.doc(`orders/${id}`).get()).data()!;
    expect(o.riderArrivedAt).toBeUndefined();
    expect(o.arrivedFar.distanceM).toBeNull();
  });

  it("a failed delivery brought back counts against the customer, once", async () => {
    const id = await onTheWay("returning");
    await db.doc(`orders/${id}`).update({ cannotDeliver: { reason: "customer_unreachable" } });
    await at(near);
    await run(riderReturnedToStore, { orderId: id });
    expect((await db.doc(`orders/${id}`).get()).get("status")).toBe("cancelled");
    expect((await db.doc(`users/${UID}`).get()).get("failedDeliveries")).toHaveLength(1);
    await expect(run(riderReturnedToStore, { orderId: id })).rejects.toThrow("ORDER_CANCELLED");
    expect((await db.doc(`users/${UID}`).get()).get("failedDeliveries")).toHaveLength(1);
  });
});

describe("failed-delivery reasons and reassignment (QA B1, C-4)", () => {
  const RIDER = "rider-1";
  const OTHER = "rider-2";
  const near = { lat: 23.333, lng: 86.362 };
  const far = { lat: 23.3424, lng: 86.362 };
  const ops = { uid: "ops-1", role: "ops" as const, email: null };

  beforeEach(async () => {
    await resetData();
    await db.doc(`users/${UID}`).set({ phone: "9800000000" });
  });

  const riderAt = (uid: string, p: { lat: number; lng: number }) =>
    db.doc(`riders/${uid}`).set({
      status: "approved",
      fullName: uid,
      phone: "9800011111",
      presence: { online: true, ...p, at: Timestamp.now(), posAt: Timestamp.now() },
    });
  const run = (fn: unknown, uid: string, data: Record<string, unknown>) =>
    (fn as { run: (r: never) => Promise<unknown> }).run(call(uid, data));

  it("a rider-side reason (unsafe location, other) doesn't count against the customer", async () => {
    for (const reason of ["unsafe_location", "other"]) {
      const id = await place();
      await db.doc(`orders/${id}`).update({
        riderId: RIDER, status: "out_for_delivery", riderStage: "returning", cannotDeliver: { reason },
      });
      await riderAt(RIDER, near);
      await run(riderReturnedToStore, RIDER, { orderId: id });
      expect((await db.doc(`orders/${id}`).get()).get("status")).toBe("cancelled");
      await resetData();
      await db.doc(`users/${UID}`).set({ phone: "9800000000" });
    }
    expect((await db.doc(`users/${UID}`).get()).get("failedDeliveries")).toBeUndefined();
  });

  it("customer_refused and wrong_address count", async () => {
    for (const reason of ["customer_refused", "wrong_address"]) {
      // A fresh cart, same customer (resetData would wipe the counter).
      await db.doc(`users/${UID}/cart/v-milk`).set({ productId: "p-milk", quantity: 1 });
      const id = await place();
      await db.doc(`orders/${id}`).update({
        riderId: RIDER, status: "out_for_delivery", riderStage: "returning", cannotDeliver: { reason },
      });
      await riderAt(RIDER, near);
      await run(riderReturnedToStore, RIDER, { orderId: id });
    }
    expect((await db.doc(`users/${UID}`).get()).get("failedDeliveries")).toHaveLength(2);
  });

  it("reassigned: the old arrival is cleared, a far arrival doesn't count, unreachable is refused", async () => {
    const id = await place();
    await db.doc(`orders/${id}`).update({
      riderId: RIDER,
      status: "out_for_delivery",
      riderStage: "at_customer",
      riderArrivedAt: Timestamp.fromMillis(Date.now() - 60 * 60_000),
      arrivedFar: { distanceM: null, at: Timestamp.now() },
      staleStep: { kind: "arrived", queuedAt: Timestamp.now(), reportedAt: Timestamp.now(), riderId: RIDER },
    });
    await riderAt(RIDER, near);
    await riderAt(OTHER, far);
    await updateOrderStatus(ops, { orderId: id, status: "out_for_delivery", riderId: OTHER });
    let o = (await db.doc(`orders/${id}`).get()).data()!;
    expect(o.riderId).toBe(OTHER);
    expect(o.riderArrivedAt).toBeUndefined();
    expect(o.arrivedFar).toBeUndefined();
    expect(o.staleStep).toBeUndefined();
    // Before "arrived": the full wait.
    await expect(run(riderCannotDeliver, OTHER, { orderId: id, reason: "customer_unreachable" })).rejects.toThrow(
      "WAIT_AT_DOOR",
    );
    await run(riderArrived, OTHER, { orderId: id });
    o = (await db.doc(`orders/${id}`).get()).data()!;
    expect(o.riderStage).toBe("at_customer");
    expect(o.riderArrivedAt).toBeUndefined();
    await expect(run(riderCannotDeliver, OTHER, { orderId: id, reason: "customer_unreachable" })).rejects.toThrow(
      "WAIT_AT_DOOR",
    );
    // Another reason still goes through.
    await run(riderCannotDeliver, OTHER, { orderId: id, reason: "wrong_address" });
    expect((await db.doc(`orders/${id}`).get()).get("riderStage")).toBe("returning");
  });
});

describe("a deleted coupon on a paid order (QA B9)", () => {
  beforeEach(() => resetData({ "v-rice": 1 }));

  it("gives nothing off and isn't flagged as overuse", async () => {
    await intent("c3", 68000 + 500, "ZYPPI50");
    await db.doc("coupons/ZYPPI50").delete();
    const orderId = await placePaidOrder("c3", "TC3", 68000 + 500);
    const o = (await db.doc(`orders/${orderId}`).get()).data()!;
    expect(o.discountPaise).toBe(0);
    expect(o.needsReview).toBeUndefined();
  });
});

describe("a paid order whose coupon ran out meanwhile (audit C-6)", () => {
  beforeEach(() => resetData({ "v-rice": 1 }));
  const TOTAL = 68000 + 500 - 5000;

  it("is placed, flagged for ops", async () => {
    await intent("c1", TOTAL, "ZYPPI50");
    await db.doc("coupons/ZYPPI50").update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    const orderId = await placePaidOrder("c1", "TC1", TOTAL);
    expect(orderId).toBeTruthy();
    const o = (await db.doc(`orders/${orderId}`).get()).data()!;
    expect(o.discountPaise).toBe(5000);
    expect(o.needsReview).toBe("coupon_overuse");
  });

  it("isn't flagged while the coupon is still good", async () => {
    await intent("c2", TOTAL, "ZYPPI50");
    const orderId = await placePaidOrder("c2", "TC2", TOTAL);
    expect((await db.doc(`orders/${orderId}`).get()).get("needsReview")).toBeUndefined();
  });
});

describe("rider app follow-ups (Batch 5: D-9, D-15, retries)", () => {
  const RIDER = "rider-1";
  const near = { lat: 23.333, lng: 86.362 };

  beforeEach(async () => {
    await resetData();
    await db.doc(`users/${UID}`).set({ phone: "9800000000" });
    await db.doc(`riders/${RIDER}`).set({
      status: "approved",
      presence: { online: true, ...near, at: Timestamp.now(), posAt: Timestamp.now() },
    });
  });

  async function onTheWay(extra: Record<string, unknown> = {}) {
    const id = await place();
    await db.doc(`orders/${id}`).update({ riderId: RIDER, status: "out_for_delivery", riderStage: "picked_up", ...extra });
    return id;
  }
  const run = (fn: unknown, data: Record<string, unknown>, uid = RIDER) =>
    (fn as { run: (r: never) => Promise<unknown> }).run(call(uid, data));

  it("refuses delivery with no handover code on file (fails closed)", async () => {
    const id = await onTheWay();
    await db.doc(`orders/${id}/private/handover`).delete();
    await expect(run(riderDeliver, { orderId: id, code: "1234", cashCollected: true })).rejects.toThrow(
      "NO_HANDOVER_CODE",
    );
    expect((await db.doc(`orders/${id}`).get()).get("status")).toBe("out_for_delivery");
    // An empty code counts as missing too.
    await db.doc(`orders/${id}/private/handover`).set({ code: "", attempts: 0 });
    await expect(run(riderDeliver, { orderId: id, code: "1234", cashCollected: true })).rejects.toThrow(
      "NO_HANDOVER_CODE",
    );
  });

  it("still delivers with the right code", async () => {
    const id = await onTheWay();
    const code = (await db.doc(`orders/${id}/private/handover`).get()).get("code") as string;
    await run(riderDeliver, { orderId: id, code, cashCollected: true });
    expect((await db.doc(`orders/${id}`).get()).get("status")).toBe("delivered");
  });

  it("a retried \"can't deliver\" with the same reason is a no-op; another reason is WRONG_STEP", async () => {
    const id = await onTheWay();
    await expect(run(riderCannotDeliver, { orderId: id, reason: "wrong_address" })).resolves.toEqual({ ok: true });
    const first = (await db.doc(`orders/${id}`).get()).get("cannotDeliver");
    await expect(run(riderCannotDeliver, { orderId: id, reason: "wrong_address" })).resolves.toEqual({ ok: true });
    const again = (await db.doc(`orders/${id}`).get()).get("cannotDeliver");
    expect(again.at.isEqual(first.at)).toBe(true);
    await expect(run(riderCannotDeliver, { orderId: id, reason: "customer_refused" })).rejects.toThrow("WRONG_STEP");
  });

  it("\"arrived\" is refused while the order is returning", async () => {
    const id = await onTheWay({ riderStage: "returning", cannotDeliver: { reason: "wrong_address" } });
    await expect(run(riderArrived, { orderId: id })).rejects.toThrow("WRONG_STEP");
    const o = (await db.doc(`orders/${id}`).get()).data()!;
    expect(o.riderStage).toBe("returning");
    expect(o.riderArrivedAt).toBeUndefined();
  });

  it("riderReportStaleStep records staleStep and an ops event, never the status", async () => {
    const id = await onTheWay({ riderStage: "at_customer" });
    const queuedAt = Date.now() - 3 * 3600_000;
    await expect(run(riderReportStaleStep, { orderId: id, kind: "deliver", queuedAt })).resolves.toEqual({ ok: true });
    const o = (await db.doc(`orders/${id}`).get()).data()!;
    expect(o.status).toBe("out_for_delivery");
    expect(o.riderStage).toBe("at_customer");
    expect(o.staleStep.kind).toBe("deliver");
    expect(o.staleStep.queuedAt.toMillis()).toBe(queuedAt);
    expect(o.staleStep.reportedAt).toBeInstanceOf(Timestamp);
    const events = await db.collection(`orders/${id}/events`).where("type", "==", "stale_step").get();
    expect(events.size).toBe(1);
    // No status: an event with one would push the customer.
    expect(events.docs[0].get("status")).toBeUndefined();
  });

  it("riderReportStaleStep guards: other rider, bad kind, closed order", async () => {
    const id = await onTheWay();
    const queuedAt = Date.now() - 3 * 3600_000;
    await db.doc("riders/rider-2").set({ status: "approved" });
    await expect(run(riderReportStaleStep, { orderId: id, kind: "arrived", queuedAt }, "rider-2")).rejects.toThrow(
      "NOT_YOUR_ORDER",
    );
    await expect(run(riderReportStaleStep, { orderId: id, kind: "pickUp", queuedAt })).rejects.toThrow("Invalid kind");
    await db.doc(`orders/${id}`).update({ status: "cancelled" });
    await expect(run(riderReportStaleStep, { orderId: id, kind: "arrived", queuedAt })).resolves.toEqual({
      ok: true,
      ignored: true,
    });
    expect((await db.doc(`orders/${id}`).get()).get("staleStep")).toBeUndefined();
  });
});
