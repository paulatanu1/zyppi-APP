import { Timestamp } from "firebase-admin/firestore";
import { beforeEach, describe, expect, it } from "vitest";
import { riderReachedStore } from "../../src/dispatch/delivery";
import { tripPay } from "../../src/dispatch/earnings";
import { repairSellerCredits, returnSellerItem, settleOrderSellers } from "../../src/marketplace/settlement";
import { projectSellerOrders } from "../../src/marketplace/seller_orders";
import { saveSellerApplication } from "../../src/marketplace/sellers";
import { adminSellerTaxReport } from "../../src/marketplace/statements";
import { dropSellers } from "../../src/orders/partial_cancel";
import { placeOrderInTx } from "../../src/orders/quote";
import type { PayURefunds } from "../../src/payments/payu";
import { db } from "../../src/shared/firebase";
import type { Actor } from "../../src/shared/roles";
import { applyOrderStats } from "../../src/stats/stats";
import { migrateOrders } from "../../scripts/migrate_b3_lib";
import { AREA, STORE_A, UID, params, resetData } from "./fixtures";

const ops = (id: string) => db.doc(`orders/${id}/private/ops`);
const call = (uid: string, data: Record<string, unknown>, token: Record<string, unknown> = {}) =>
  ({ auth: { uid, token: { firebase: { sign_in_provider: "phone" }, ...token } }, app: { appId: "test" }, data, rawRequest: {} }) as never;
const run = (fn: unknown, req: never) => (fn as { run: (r: never) => Promise<unknown> }).run(req);
const placedAt = Timestamp.fromMillis(Date.parse("2026-12-01T06:00:00Z")); // 11:30 IST
const DAY = "stats/daily/days/2026-12-01";
const AREA_DAY = `stats/areas/days/${AREA}_2026-12-01`;
const system: Actor = { uid: "ops-1", role: "ops", email: null };
const noPayU: PayURefunds = { request: async () => ({ ok: true, requestId: "r" }), check: async () => "succeeded" };

describe("checkout writes orders/{id}/private/ops (Batch 3 R2)", () => {
  beforeEach(async () => {
    await resetData({ "v-rice": 1 });
    const offerId = `sujoy_${AREA}_v-milk`;
    const line = { productId: "p-milk", variantId: "v-milk", sellerId: "sujoy", serviceAreaId: AREA };
    await db.doc("stores/seller_sujoy").set({
      name: "Sujoy", sellerId: "sujoy", serviceAreaId: AREA, isActive: true, hours: { open: "00:00", close: "23:59" },
      address: "Station Rd", lat: 23.3335, lng: 86.3625, phone: "+919800022222",
    });
    await db.doc("sellers/sujoy").set({ shopName: "Sujoy", status: "approved", model: "supply", fulfilment: "seller_shop", isOnline: true });
    await db.doc(`offers/${offerId}`).set(line);
    await db.doc(`listings/${offerId}`).set({ ...line, model: "supply", sellerPricePaise: 2000, zyppiPricePaise: 2000, isActive: true });
    await db.doc("inventory/seller_sujoy_sujoy_v-milk").set({ ...line, storeId: "seller_sujoy", quantity: 32 });
    await db.doc(`users/${UID}/cart/${offerId}`).set({ productId: "p-milk", variantId: "v-milk", offerId, quantity: 2 });
  });

  it("creates ops with stops, lines, totals and statsCounted 0; the order has none of them (R2, no dual-write)", async () => {
    const id = await db.runTransaction((tx) => placeOrderInTx(tx, params() as never, { status: "pending", providerReference: null }));
    const o = (await db.doc(`orders/${id}`).get()).data()!;
    const p = (await ops(id).get()).data()!;
    expect(p.stops.seller_sujoy).toEqual({ address: "Station Rd", lat: 23.3335, lng: 86.3625, phone: "+919800022222" });
    expect(Object.keys(p.stops).sort()).toEqual(Object.keys(o.pickups).sort());
    const milk = p.lines["sujoy|p-milk|v-milk"];
    expect(milk.payoutPaise).toBeGreaterThan(0);
    expect(p.lines["zyppi|p-rice|v-rice"]).toBeDefined();
    expect(p.sellerTotals.sujoy).toEqual({ itemTotalPaise: expect.any(Number), payoutPaise: milk.payoutPaise * 2 });
    expect(p.payoutTotalPaise).toBe(milk.payoutPaise * 2);
    expect(p.marginTotalPaise).toBe(milk.marginPaise * 2 + p.lines["zyppi|p-rice|v-rice"].marginPaise);
    expect(p.statsCounted).toEqual({ payoutPaise: 0, marginPaise: 0 });
    // R2: the old copies are no longer written on the order (the customer can read it).
    for (const stop of Object.values(o.pickups) as Record<string, unknown>[]) {
      expect(Object.keys(stop).sort()).toEqual(["items", "otpRequired", "sellerId", "seq", "status", "storeName"]);
    }
    for (const item of o.items as Record<string, unknown>[]) {
      expect(item.payoutPaise).toBeUndefined();
      expect(item.marginPaise).toBeUndefined();
    }
    expect([o.sellerTotals, o.payoutTotalPaise, o.marginTotalPaise]).toEqual([undefined, undefined, undefined]);
    expect(o.sellerIds).toEqual(["sujoy"]);
  });
});

describe("settlement reads ops first", () => {
  beforeEach(async () => {
    await resetData({});
    await db.doc("sellers/s1").set({ name: "Shop", gstin: null });
  });

  it("credits from ops.sellerTotals; an order without ops uses its own", async () => {
    const after = { status: "delivered", sellerIds: ["s1"], sellerTotals: { s1: { itemTotalPaise: 20000, payoutPaise: 18000 } } };
    await ops("o-new").set({ sellerTotals: { s1: { itemTotalPaise: 20000, payoutPaise: 15000 } } });
    await settleOrderSellers("o-new", { status: "out_for_delivery" }, after, "e1");
    await settleOrderSellers("o-old", { status: "out_for_delivery" }, after, "e2");
    expect((await db.doc("sellers/s1/earnings/o-new_order").get()).get("payoutPaise")).toBe(15000);
    expect((await db.doc("sellers/s1/earnings/o-old_order").get()).get("payoutPaise")).toBe(18000);
  });

  it("an own-stock order (sellerIds []) reads no ops and credits nobody (QA D6)", async () => {
    // A stray ops doc would credit s1 if it were read.
    await ops("o-own").set({ sellerTotals: { s1: { itemTotalPaise: 100, payoutPaise: 90 } } });
    await settleOrderSellers("o-own", { status: "out_for_delivery" }, { status: "delivered", sellerIds: [], sellerTotals: {} }, "e-own");
    expect((await db.doc("sellers/s1/earnings/o-own_order").get()).exists).toBe(false);
  });

  it("repair finds seller totals in ops (getAll) when the order has none", async () => {
    const now = Date.now();
    await db.doc("orders/o-r").set({ status: "delivered", sellerIds: ["s1"], updatedAt: Timestamp.fromMillis(now - 3600_000) });
    await ops("o-r").set({ sellerTotals: { s1: { itemTotalPaise: 10000, payoutPaise: 9000 } } });
    expect(await repairSellerCredits(now)).toBe(1);
    expect((await db.doc("sellers/s1/earnings/o-r_order").get()).get("payoutPaise")).toBe(9000);
    expect(await repairSellerCredits(now)).toBe(0);
  });

  it("a return takes the line's payout from ops by line key", async () => {
    await db.doc("orders/o-ret").set({
      status: "delivered",
      items: [{ productId: "p1", variantId: "v1", sellerId: "s1", quantity: 2, pricePaise: 10000, name: "Ghee" }],
    });
    await ops("o-ret").set({ lines: { "s1|p1|v1": { payoutPaise: 9000, marginPaise: 1000 } } });
    await db.doc("sellers/s1/earnings/o-ret_order").set({ ledger: "seller", type: "order", status: "held", amountPaise: 17982 });
    await returnSellerItem(system, { orderId: "o-ret", index: 0, quantity: 1, sellerAtFault: true, reason: "damaged" });
    expect((await db.doc("sellers/s1/earnings/o-ret_return_0_1").get()).get("payoutPaise")).toBe(-9000);
  });
});

describe("partial cancel updates ops in the same transaction", () => {
  const item = (sellerId: string, pricePaise: number, quantity: number) => ({
    productId: `p-${sellerId}`, variantId: `v-${sellerId}`, name: `Item ${sellerId}`, unit: "1 pc", image: null,
    quantity, pricePaise, sellerId, sellerName: `Shop ${sellerId}`, offerId: null, model: "commission",
    payoutPaise: pricePaise - 10, marginPaise: 10,
  });
  async function seed(withOps: boolean) {
    await resetData({});
    await db.doc("inventory/st1_s1_v-s1").set({ storeId: "st1", sellerId: "s1", productId: "p-s1", variantId: "v-s1", quantity: 0, reserved: 1 });
    await db.doc("inventory/st2_s2_v-s2").set({ storeId: "st2", sellerId: "s2", productId: "p-s2", variantId: "v-s2", quantity: 0, reserved: 2 });
    const order = {
      userId: UID, status: "placed", items: [item("s1", 10000, 1), item("s2", 15000, 2)],
      allocations: [
        { storeId: "st1", sellerId: "s1", productId: "p-s1", variantId: "v-s1", quantity: 1 },
        { storeId: "st2", sellerId: "s2", productId: "p-s2", variantId: "v-s2", quantity: 2 },
      ],
      pickups: {
        st1: { sellerId: "s1", otpRequired: true, status: "pending", items: [], lat: 23.1, lng: 86.1, phone: "1" },
        st2: { sellerId: "s2", otpRequired: true, status: "accepted", items: [], lat: 23.2, lng: 86.2, phone: "2" },
      },
      pickupOrder: ["st1", "st2"], pickupCount: 2, reservedStores: ["st1", "st2"], sellerIds: ["s1", "s2"],
      sellerStatus: { s1: "pending", s2: "accepted" }, sellersPending: true,
      sellerTotals: { s1: { itemTotalPaise: 10000, payoutPaise: 9990 }, s2: { itemTotalPaise: 30000, payoutPaise: 29980 } },
      payoutTotalPaise: 39970, marginTotalPaise: 30,
      itemTotalPaise: 40000, discountPaise: 0, deliveryFeePaise: 0, totalPaise: 40000, walletPaise: 0,
      paymentMethod: "Cash on delivery", cashToCollectPaise: 40000,
      payment: { method: "Cash on delivery", status: "pending", amountPaise: 40000, providerReference: null },
    };
    await db.doc("orders/o-p").set(order);
    if (withOps) {
      const { buildOrderOps } = await import("../../src/orders/ops_model");
      await ops("o-p").set(buildOrderOps(order, { payoutPaise: 39970, marginPaise: 30 }));
    }
  }

  it("drops the seller's lines, totals and stop from ops", async () => {
    await seed(true);
    await dropSellers(system, "o-p", ["s1"], { reason: "out of stock", statusLabel: "rejected", issueBy: "u-s1" }, noPayU);
    const p = (await ops("o-p").get()).data()!;
    expect(Object.keys(p.lines)).toEqual(["s2|p-s2|v-s2"]);
    expect(p.sellerTotals).toEqual({ s2: { itemTotalPaise: 30000, payoutPaise: 29980 } });
    expect([p.payoutTotalPaise, p.marginTotalPaise]).toEqual([29980, 20]);
    expect(Object.keys(p.stops)).toEqual(["st2"]);
    expect(p.statsCounted).toEqual({ payoutPaise: 39970, marginPaise: 30 }); // the stats trigger moves it
    const o = (await db.doc("orders/o-p").get()).data()!;
    // R2: the old totals come off the order and the kept items lose their money.
    expect([o.sellerTotals, o.payoutTotalPaise, o.marginTotalPaise]).toEqual([undefined, undefined, undefined]);
    expect(o.items).toHaveLength(1);
    expect(o.items[0].payoutPaise).toBeUndefined();
    expect(o.items[0].marginPaise).toBeUndefined();
  });

  it("an order without ops gets one in the same transaction (R2-D3), with the legacy statsCounted, and stats count once", async () => {
    await seed(false);
    // Stats as the old counting had them for this order.
    const before = (await db.doc("orders/o-p").get()).data()!;
    const placed = { ...before, placedAt, serviceAreaId: AREA };
    await db.doc("orders/o-p").update({ placedAt, serviceAreaId: AREA });
    await applyOrderStats("lc-1", "o-p", undefined, placed);
    expect((await db.doc(DAY).get()).get("payoutPaise")).toBe(39970);

    await dropSellers(system, "o-p", ["s1"], { reason: "out of stock", statusLabel: "rejected", issueBy: "u-s1" }, noPayU);
    const p = (await ops("o-p").get()).data()!;
    expect(Object.keys(p.lines)).toEqual(["s2|p-s2|v-s2"]);
    expect(p.lines["s2|p-s2|v-s2"]).toEqual({ payoutPaise: 14990, marginPaise: 10 });
    expect(p.sellerTotals).toEqual({ s2: { itemTotalPaise: 30000, payoutPaise: 29980 } });
    expect([p.payoutTotalPaise, p.marginTotalPaise]).toEqual([29980, 20]);
    expect(p.stops).toEqual({ st2: { address: null, lat: 23.2, lng: 86.2, phone: "2" } });
    expect(p.statsCounted).toEqual({ payoutPaise: 39970, marginPaise: 30 }); // legacyStatsCounted of the order as read
    const after = (await db.doc("orders/o-p").get()).data()!;
    expect([after.sellerTotals, after.payoutTotalPaise, after.marginTotalPaise]).toEqual([undefined, undefined, undefined]);
    expect(after.items[0].payoutPaise).toBeUndefined();

    await applyOrderStats("lc-2", "o-p", placed, after);
    await applyOrderStats("lc-2b", "o-p", placed, after); // delivered again, new id
    const day = (await db.doc(DAY).get()).data()!;
    expect([day.payoutPaise, day.marginPaise]).toEqual([29980, 20]);
    expect((await ops("o-p").get()).get("statsCounted")).toEqual({ payoutPaise: 29980, marginPaise: 20, home: { day: "2026-12-01", areaId: AREA } });
  });
});

describe("seller projection keeps payout on writes that don't touch items", () => {
  beforeEach(() => resetData({}));

  it("sets the full view on create / items change and merges otherwise", async () => {
    // Items without payout (as after R2 + the scrub): only ops has it.
    const created = {
      status: "placed", sellerIds: ["sima"], sellerStatus: { sima: "accepted" }, placedAt,
      items: [{ productId: "p1", variantId: "v1", sellerId: "sima", name: "Ghee", unit: "1 L", quantity: 2, pricePaise: 10000 }],
      pickups: { seller_sima: { sellerId: "sima", otpRequired: true, status: "accepted" } },
    };
    await ops("o-v").set({ lines: { "sima|p1|v1": { payoutPaise: 9000, marginPaise: 1000 } } });
    const view = db.doc("sellers/sima/orders/o-v");
    await projectSellerOrders("o-v", ["sima"], undefined, created, null);
    expect((await view.get()).get("payoutPaise")).toBe(18000);

    const riderSet = { ...created, riderName: "Ravi" };
    // Ops gone: a merge write must not need it, nor wipe the payout.
    await ops("o-v").delete();
    await projectSellerOrders("o-v", ["sima"], created, riderSet, null);
    const v = (await view.get()).data()!;
    expect(v.riderName).toBe("Ravi");
    expect(v.payoutPaise).toBe(18000);
    expect(v.items[0].payoutPaise).toBe(9000);
  });
});

describe("stats: payout / margin = current − statsCounted from ops", () => {
  beforeEach(() => resetData({}));
  const counts = async () => {
    const d = (await db.doc(DAY).get()).data() ?? {};
    return [d.payoutPaise ?? 0, d.marginPaise ?? 0];
  };
  const order = (over: Record<string, unknown> = {}) => ({
    status: "placed", placedAt, serviceAreaId: AREA, totalPaise: 30000,
    items: [{ productId: "p1", variantId: "v1", sellerId: "s1", quantity: 2, pricePaise: 10000 }],
    ...over,
  });

  it("counts ops totals once, follows a partial cancel and a cancel, and ignores late or repeated events", async () => {
    const placed = order();
    await db.doc("orders/o-s").set(placed);
    await ops("o-s").set({ payoutTotalPaise: 18000, marginTotalPaise: 2000, statsCounted: { payoutPaise: 0, marginPaise: 0 } });
    await applyOrderStats("e1", "o-s", undefined, placed);
    await applyOrderStats("e1", "o-s", undefined, placed); // retried
    expect(await counts()).toEqual([18000, 2000]);
    expect((await db.doc(AREA_DAY).get()).get("payoutPaise")).toBe(18000);
    expect((await ops("o-s").get()).get("statsCounted")).toEqual({ payoutPaise: 18000, marginPaise: 2000, home: { day: "2026-12-01", areaId: AREA } });

    // Partial cancel: items and ops change together.
    const partial = order({ items: [{ ...placed.items[0], quantity: 1 }], totalPaise: 20000 });
    await db.doc("orders/o-s").set(partial);
    await ops("o-s").update({ payoutTotalPaise: 9000, marginTotalPaise: 1000 });
    await applyOrderStats("e2", "o-s", placed, partial);
    expect(await counts()).toEqual([9000, 1000]);

    // A write that can't change payout reads nothing and changes nothing there.
    await applyOrderStats("e3", "o-s", partial, { ...partial, riderStage: "at_store" });
    expect(await counts()).toEqual([9000, 1000]);

    const cancelled = { ...partial, status: "cancelled" };
    await db.doc("orders/o-s").set(cancelled);
    await applyOrderStats("e4", "o-s", partial, cancelled);
    expect(await counts()).toEqual([0, 0]);
    // The partial-cancel event delivered again, late (new id): still 0.
    await applyOrderStats("e2-late", "o-s", placed, partial);
    expect(await counts()).toEqual([0, 0]);
    expect((await db.doc(DAY).get()).get("cancelled")).toBe(1);
  });

  it("an order without ops keeps the old counting from its own fields", async () => {
    const legacy = order({ payoutTotalPaise: 5000, marginTotalPaise: 700 });
    await db.doc("orders/o-l").set(legacy);
    await applyOrderStats("l1", "o-l", undefined, legacy);
    expect(await counts()).toEqual([5000, 700]);
    const cancelled = { ...legacy, status: "cancelled" };
    await applyOrderStats("l2", "o-l", legacy, cancelled);
    expect(await counts()).toEqual([0, 0]);
    expect((await ops("o-l").get()).exists).toBe(false);
  });
});

describe("geofence and trip pay read stop positions from ops", () => {
  const RIDER = "rider-b3";
  const shop = { lat: 23.3335, lng: 86.3625 };
  beforeEach(async () => {
    await resetData({});
    await db.doc("sellers/sujoy").set({ shopName: "Sujoy" });
  });
  const riderAt = (p: { lat: number; lng: number }) =>
    db.doc(`riders/${RIDER}`).set({ status: "approved", presence: { online: true, ...p, at: Timestamp.now(), posAt: Timestamp.now() } });
  const scrubbedOrder = {
    userId: UID, status: "placed", riderId: RIDER, riderStage: "accepted",
    pickups: { seller_sujoy: { sellerId: "sujoy", otpRequired: true, status: "ready" } },
    pickupOrder: ["seller_sujoy"],
    address: { lat: 23.34, lng: 86.37 },
    serviceAreaId: AREA,
  };

  it("riderReachedStore checks the 150 m fence against ops.stops", async () => {
    await db.doc("orders/o-g").set(scrubbedOrder);
    await ops("o-g").set({ stops: { seller_sujoy: { address: "Station Rd", ...shop, phone: null } } });
    await riderAt({ lat: 23.35, lng: 86.3625 }); // ~1.8 km away
    await expect(run(riderReachedStore, call(RIDER, { orderId: "o-g", storeId: "seller_sujoy" }))).rejects.toThrow("NOT_AT_STORE");
    await riderAt({ lat: 23.3336, lng: 86.3625 });
    expect(await run(riderReachedStore, call(RIDER, { orderId: "o-g", storeId: "seller_sujoy" }))).toEqual({ ok: true });
  });

  it("trip pay distance is the same from ops as from the old stop fields", async () => {
    await db.doc("orders/o-new").set(scrubbedOrder);
    await ops("o-new").set({ stops: { seller_sujoy: { address: null, ...shop, phone: null } } });
    const oldShape = { ...scrubbedOrder, pickups: { seller_sujoy: { ...scrubbedOrder.pickups.seller_sujoy, ...shop } } };
    await db.doc("orders/o-old").set(oldShape);
    const [a, b] = await Promise.all([
      db.runTransaction((tx) => tripPay(tx, scrubbedOrder, db.doc("orders/o-new"))),
      db.runTransaction((tx) => tripPay(tx, oldShape, db.doc("orders/o-old"))),
    ]);
    expect(a.pay.distanceM).toBeGreaterThan(0);
    expect(a.pay.distanceM).toBe(b.pay.distanceM);
    expect(a.pay.totalPaise).toBe(b.pay.totalPaise);
  });
});

describe("seller PII: private/owner, masked UPI, blank = keep (Batch 3 R1)", () => {
  const pin = { lat: 23.3322, lng: 86.3616 };
  const photo = (n: string) => ({ path: `sellers/u-sima/kyc/${n}.jpg`, ...pin, takenAt: "2026-11-01T10:00:00Z" });
  const application = (over: Record<string, unknown> = {}) => ({
    ownerName: "Sima Kumari", phone: "9800022222", email: "sima@example.com", pan: "ABCDE1234F", aadhaarLast4: "4321",
    shopName: "Sima General Store", shopCategory: "stationery", address: "Station Road, Purulia 723101", ...pin,
    serviceAreaId: AREA, hours: { open: "08:00", close: "21:30" }, model: "supply", fulfilment: "seller_shop",
    docs: { selfie: photo("selfie"), shopPhoto1: photo("shop1") },
    payout: { method: "upi", upiId: "sima@okaxis" },
    ...over,
  });
  beforeEach(() => resetData({}));

  it("writes private/owner, masks the UPI ID on the main doc and keeps both on a blank re-save", async () => {
    await saveSellerApplication("u-sima", null, application());
    const main = (await db.doc("sellers/u-sima").get()).data()!;
    const owner = (await db.doc("sellers/u-sima/private/owner").get()).data()!;
    expect(owner).toMatchObject({ pan: "ABCDE1234F", aadhaarLast4: "4321", email: "sima@example.com" });
    expect(Object.keys(owner.docs).sort()).toEqual(["selfie", "shopPhoto1"]);
    expect(main.payout).toEqual({ method: "upi", upiId: null, upiMasked: "si••••@okaxis", accountLast4: null, ifsc: null });
    expect(main.pan).toBe("ABCDE1234F"); // R1 dual-write
    expect((await db.doc("sellers/u-sima/private/payout").get()).get("upiId")).toBe("sima@okaxis");

    // An older app after the scrub: no PAN / Aadhaar / email / docs / UPI to prefill.
    await saveSellerApplication("u-sima", null, application({ pan: "", aadhaarLast4: "", email: "", docs: {}, payout: null, shopName: "Sima Stores" }));
    const again = (await db.doc("sellers/u-sima/private/owner").get()).data()!;
    expect(again).toMatchObject({ pan: "ABCDE1234F", aadhaarLast4: "4321", email: "sima@example.com" });
    expect(Object.keys(again.docs).sort()).toEqual(["selfie", "shopPhoto1"]);
    const main2 = (await db.doc("sellers/u-sima").get()).data()!;
    expect(main2.shopName).toBe("Sima Stores");
    expect(main2.payout.upiMasked).toBe("si••••@okaxis");
    expect((await db.doc("sellers/u-sima/private/payout").get()).get("upiId")).toBe("sima@okaxis");
  });

  it("the finance tax report takes PAN from private/owner, else the main doc", async () => {
    await db.doc("sellers/s-new").set({ shopName: "New", pan: "" });
    await db.doc("sellers/s-new/private/owner").set({ pan: "ABCDE1234F" });
    await db.doc("sellers/s-old").set({ shopName: "Old", pan: "FGHIJ5678K" });
    for (const id of ["s-new", "s-old"]) {
      await db.doc(`sellers/${id}/earnings/o_${id}`).set({ ledger: "seller", type: "order", day: "2026-11-10", grossPaise: 1000, payoutPaise: 900, tcsPaise: 0, tdsPaise: 1, amountPaise: 899 });
    }
    const res = (await run(adminSellerTaxReport, call("fin", { month: "2026-11" }, { role: "finance" }))) as { rows: { sellerId: string; pan: string }[] };
    expect(Object.fromEntries(res.rows.map((r) => [r.sellerId, r.pan]))).toEqual({ "s-new": "ABCDE1234F", "s-old": "FGHIJ5678K" });
  });
});

describe("an R2 order end to end (no money or stop contacts on the order)", () => {
  const RIDER = "rider-r2";
  const offerId = `sujoy_${AREA}_v-milk`;
  beforeEach(async () => {
    await resetData({ "v-rice": 1 });
    const line = { productId: "p-milk", variantId: "v-milk", sellerId: "sujoy", serviceAreaId: AREA };
    await db.doc("stores/seller_sujoy").set({
      name: "Sujoy", sellerId: "sujoy", serviceAreaId: AREA, isActive: true, hours: { open: "00:00", close: "23:59" },
      address: "Station Rd", lat: 23.3335, lng: 86.3625, phone: "+919800022222",
    });
    await db.doc("sellers/sujoy").set({ shopName: "Sujoy", name: "Sujoy", status: "approved", model: "supply", fulfilment: "seller_shop", isOnline: true, gstin: null });
    await db.doc(`offers/${offerId}`).set(line);
    await db.doc(`listings/${offerId}`).set({ ...line, model: "supply", sellerPricePaise: 2000, zyppiPricePaise: 2000, isActive: true });
    await db.doc("inventory/seller_sujoy_sujoy_v-milk").set({ ...line, storeId: "seller_sujoy", quantity: 32 });
    await db.doc(`users/${UID}/cart/${offerId}`).set({ productId: "p-milk", variantId: "v-milk", offerId, quantity: 2 });
  });
  const riderAt = (p: { lat: number; lng: number }) =>
    db.doc(`riders/${RIDER}`).set({ status: "approved", presence: { online: true, ...p, at: Timestamp.now(), posAt: Timestamp.now() } });

  it("settles, projects the payout, passes the geofence, pays the same trip, partially cancels and counts stats once", async () => {
    const id = await db.runTransaction((tx) => placeOrderInTx(tx, params() as never, { status: "pending", providerReference: null }));
    const ref = db.doc(`orders/${id}`);
    // Pin the stats day (placedAt is a server timestamp).
    await ref.update({ placedAt });
    const created = (await ref.get()).data()!;
    const p = (await ops(id).get()).data()!;
    const milkPayout = p.lines["sujoy|p-milk|v-milk"].payoutPaise as number;

    // Stats: created → ops totals, once.
    await applyOrderStats("r2-1", id, undefined, created);
    await applyOrderStats("r2-1", id, undefined, created);
    const day0 = (await db.doc(DAY).get()).data()!;
    expect([day0.payoutPaise, day0.marginPaise]).toEqual([p.payoutTotalPaise, p.marginTotalPaise]);

    // Seller projection: payout from ops.
    await projectSellerOrders(id, ["sujoy"], undefined, created, null);
    expect((await db.doc(`sellers/sujoy/orders/${id}`).get()).get("payoutPaise")).toBe(milkPayout * 2);

    // Settlement (as if delivered): credit from ops.sellerTotals.
    await settleOrderSellers(id, { ...created, status: "out_for_delivery" }, { ...created, status: "delivered" }, "r2-settle");
    expect((await db.doc(`sellers/sujoy/earnings/${id}_order`).get()).get("payoutPaise")).toBe(milkPayout * 2);

    // Geofence and trip pay from ops.stops.
    await ref.update({ riderId: RIDER, riderStage: "accepted", "pickups.seller_sujoy.status": "ready" });
    await riderAt({ lat: 23.35, lng: 86.3625 });
    await expect(run(riderReachedStore, call(RIDER, { orderId: id, storeId: "seller_sujoy" }))).rejects.toThrow("NOT_AT_STORE");
    await riderAt({ lat: 23.3336, lng: 86.3625 });
    expect(await run(riderReachedStore, call(RIDER, { orderId: id, storeId: "seller_sujoy" }))).toEqual({ ok: true });
    const now = (await ref.get()).data()!;
    const oldShape = { ...now, pickups: Object.fromEntries(Object.entries(now.pickups as Record<string, Record<string, unknown>>).map(([sid, s]) => [sid, { ...s, ...p.stops[sid] }])) };
    await db.doc("orders/r2-old-shape").set(oldShape);
    const [a, b] = await Promise.all([
      db.runTransaction((tx) => tripPay(tx, now, ref)),
      db.runTransaction((tx) => tripPay(tx, oldShape, db.doc("orders/r2-old-shape"))),
    ]);
    expect(a.pay.distanceM).toBeGreaterThan(0);
    expect([a.pay.distanceM, a.pay.totalPaise]).toEqual([b.pay.distanceM, b.pay.totalPaise]);

    // Partial cancel: Sujoy drops out, the rice stays.
    await ref.update({ riderId: null, riderStage: null });
    const beforeDrop = (await ref.get()).data()!;
    await dropSellers(system, id, ["sujoy"], { reason: "out of stock", statusLabel: "rejected", issueBy: "u-sujoy" }, noPayU);
    const afterDrop = (await ref.get()).data()!;
    const p2 = (await ops(id).get()).data()!;
    expect(Object.keys(p2.lines)).toEqual(["zyppi|p-rice|v-rice"]);
    expect([p2.payoutTotalPaise, p2.sellerTotals]).toEqual([0, {}]);
    expect(Object.keys(p2.stops)).not.toContain("seller_sujoy");
    expect([afterDrop.sellerTotals, afterDrop.payoutTotalPaise, afterDrop.marginTotalPaise]).toEqual([undefined, undefined, undefined]);
    await applyOrderStats("r2-2", id, beforeDrop, afterDrop);
    await applyOrderStats("r2-2-late", id, beforeDrop, afterDrop);
    const day1 = (await db.doc(DAY).get()).data()!;
    expect([day1.payoutPaise ?? 0, day1.marginPaise]).toEqual([0, p2.marginTotalPaise]);
  });
});

describe("Phase B scrub: no side effects; returns still debit the right line", () => {
  beforeEach(() => resetData({}));
  const legacy = {
    userId: UID, status: "delivered", placedAt, serviceAreaId: AREA, totalPaise: 30000, itemTotalPaise: 30000,
    sellerIds: ["s1"], sellerStatus: { s1: "accepted" },
    items: [
      { productId: "p1", variantId: "v1", sellerId: "s1", name: "Ghee", unit: "1 L", quantity: 2, pricePaise: 10000, payoutPaise: 9000, marginPaise: 1000 },
      { productId: "p2", variantId: "v2", sellerId: "s1", name: "Oil", unit: "1 L", quantity: 1, pricePaise: 10000, payoutPaise: 8000, marginPaise: 2000 },
    ],
    sellerTotals: { s1: { itemTotalPaise: 30000, payoutPaise: 26000 } }, payoutTotalPaise: 26000, marginTotalPaise: 4000,
    pickups: { st1: { seq: 1, storeName: "Shop", sellerId: "s1", otpRequired: true, status: "picked", address: "Rd", lat: 23.3, lng: 86.3, phone: "+91980" } },
    pickupOrder: ["st1"],
  };

  it("the scrub's order write changes no stats, adds no events and leaves the projection's updatedAt alone", async () => {
    await db.doc("orders/o-sc").set(legacy);
    await applyOrderStats("sc-0", "o-sc", undefined, legacy); // old counting
    await migrateOrders(db, { apply: true, scrub: false }); // Phase A
    await projectSellerOrders("o-sc", ["s1"], undefined, legacy, null);
    const view0 = await db.doc("sellers/s1/orders/o-sc").get();
    const day0 = (await db.doc(DAY).get()).data()!;

    const r = await migrateOrders(db, { apply: true, scrub: true });
    expect(r.scrubbed).toBe(1);
    const scrubbed = (await db.doc("orders/o-sc").get()).data()!;
    // What the triggers do with that write:
    await applyOrderStats("sc-1", "o-sc", legacy, scrubbed);
    await projectSellerOrders("o-sc", ["s1"], legacy, scrubbed, null);
    expect((await db.doc("stats/events/ids/sc-1").get()).exists).toBe(false);
    const day1 = (await db.doc(DAY).get()).data()!;
    expect({ ...day1, updatedAt: null }).toEqual({ ...day0, updatedAt: null });
    expect(day1.payoutPaise).toBe(26000);
    expect((await ops("o-sc").get()).get("statsCounted")).toEqual({ payoutPaise: 26000, marginPaise: 4000 });
    const view1 = await db.doc("sellers/s1/orders/o-sc").get();
    expect(view1.get("updatedAt").isEqual(view0.get("updatedAt"))).toBe(true);
    expect(view1.get("payoutPaise")).toBe(26000);
    expect((await db.collection("orders/o-sc/events").get()).size).toBe(0);
  });

  it("a return after the scrub takes the line's payout from ops", async () => {
    await db.doc("orders/o-rs").set(legacy);
    await migrateOrders(db, { apply: true, scrub: false });
    await migrateOrders(db, { apply: true, scrub: true });
    expect(((await db.doc("orders/o-rs").get()).get("items") as Record<string, unknown>[])[1].payoutPaise).toBeUndefined();
    await db.doc("sellers/s1").set({ name: "Shop", gstin: null });
    await db.doc("sellers/s1/earnings/o-rs_order").set({ ledger: "seller", type: "order", status: "held", amountPaise: 25948 });
    await returnSellerItem(system, { orderId: "o-rs", index: 1, quantity: 1, sellerAtFault: true, reason: "damaged" });
    expect((await db.doc("sellers/s1/earnings/o-rs_return_1_1").get()).get("payoutPaise")).toBe(-8000);
  });
});

// Keep the import used (fixtures' store ids are part of resetData).
void STORE_A;
