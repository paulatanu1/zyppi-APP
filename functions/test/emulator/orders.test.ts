import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/shared/firebase";
import { MAX_CART_LINES, OrderError, TOO_MANY_CART_LINES, placeOrderInTx, quoteOrder } from "../../src/orders/quote";
import { placePaidOrder } from "../../src/payments/place_paid_order";
import { STORE_A, STORE_B, UID, params, resetData } from "./fixtures";

const quote = (p = params()) => db.runTransaction((tx) => quoteOrder(tx, p as never));
const place = (p = params()) =>
  db.runTransaction((tx) =>
    placeOrderInTx(tx, p as never, { status: "pending", providerReference: null }),
  );
const stockOf = async (store: string, variant: string) =>
  (await db.doc(`inventory/${store}_${variant}`).get()).get("quantity");

async function intent(id: string, amountPaise: number) {
  await db.doc(`paymentIntents/${id}`).set({
    userId: UID, amountPaise, paymentMethod: "UPI", addressId: "home",
    deliverySlotId: "slot-1", couponCode: null, tipPaise: 0, status: "created", orderId: null,
  });
}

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
