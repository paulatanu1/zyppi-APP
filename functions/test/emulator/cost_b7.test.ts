import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backfillPresence, backfillRiderTotals } from "../../scripts/backfill_b7_lib";
import { offerOrder, stillPickable } from "../../src/dispatch/dispatch";
import { addRiderTotals, istDayAndWeek } from "../../src/dispatch/earnings";
import { DEFAULT_RIDER_CONFIG } from "../../src/dispatch/model";
import { settleIncentivesOn } from "../../src/dispatch/pay";
import { clearRiderConfigCache, fillFreePresenceNulls, riderPing, writeAcceptedPing } from "../../src/dispatch/presence";
import {
  OFFERS_CONTEXT_DOC,
  RERANK_QUEUE,
  bumpOffersContextVersion,
  clearRebuildContextCache,
  handleSellerWrite,
  handleStoreWrite,
  queueSellerRerank,
  rebuildProductOffers,
  rebuildSellerProducts,
  rerankQueuedSellers,
  setRebuildContextCacheForTests,
} from "../../src/marketplace/offers_sync";
import { db } from "../../src/shared/firebase";
import { AREA, STORE_A, resetData } from "./fixtures";

// Batch 7 (cost), emulator: B7-0/1 offers rebuild, B7-2 dispatch, B7-3
// riderPing write-skip, B7-7 rider totals + backfills, B7-9 incentives.

const call = (uid: string, data: Record<string, unknown>) =>
  ({ auth: { uid, token: { firebase: { sign_in_provider: "password" } } }, app: { appId: "test" }, data, rawRequest: {} }) as never;
const run = (fn: unknown, uid: string, data: Record<string, unknown>) =>
  (fn as { run: (r: never) => Promise<unknown> }).run(call(uid, data));

const updateTime = async (path: string) => (await db.doc(path).get()).updateTime?.toMillis() ?? null;

/** Every offers.rebuild line logged while `fn` runs. */
async function rebuildLogs(fn: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const info = vi.spyOn(logger, "info").mockImplementation(() => {});
  try {
    await fn();
    return info.mock.calls.filter((c) => c[0] === "offers.rebuild").map((c) => c[1] as Record<string, unknown>);
  } finally {
    info.mockRestore();
  }
}

afterEach(() => {
  setRebuildContextCacheForTests(null);
  clearRebuildContextCache();
  clearRiderConfigCache();
});

// ------------------------------------------------------------------ offers

describe("offers rebuild (B7-0, B7-1)", () => {
  const SELLER = "sima";
  const SHOP = "shop-sima";
  const sellerDoc = (over: Record<string, unknown> = {}) => ({
    shopName: "Sima Store",
    status: "approved",
    model: "subscription",
    fulfilment: "seller_shop",
    isOnline: true,
    rating: { avg: 4.6, count: 40 },
    stats: { orders: 120, cancelled: 0, lateAccepts: 0 },
    subscription: { status: "active" },
    ...over,
  });

  beforeEach(async () => {
    await resetData();
    const b = db.batch();
    b.set(db.doc(`sellers/${SELLER}`), sellerDoc());
    b.set(db.doc(`stores/${SHOP}`), { serviceAreaId: AREA, name: "Sima", isActive: true, sellerId: SELLER });
    for (const [p, v, mrp] of [["p-milk", "v-milk", 6800], ["p-rice", "v-rice", 75000]] as const) {
      b.set(db.doc(`listings/${SELLER}_${AREA}_${v}`), {
        sellerId: SELLER,
        serviceAreaId: AREA,
        productId: p,
        variantId: v,
        model: "subscription",
        sellerPricePaise: mrp - 900,
        zyppiPricePaise: null,
        addon: null,
        specialDiscount: null,
        isActive: true,
      });
      b.set(db.doc(`inventory/${SHOP}_${SELLER}_${v}`), { sellerId: SELLER, productId: p, variantId: v, storeId: SHOP, quantity: 5 });
    }
    await b.commit();
    await rebuildSellerProducts(SELLER);
  });

  const offersOf = async (productId: string) =>
    (await db.collection("offers").where("productId", "==", productId).get()).docs
      .map((d) => {
        const { updatedAt: _u, ...rest } = d.data();
        return { id: d.id, ...rest };
      })
      .sort((a, b) => a.id.localeCompare(b.id));

  it("the shared context gives the same offers as a standalone rebuild", async () => {
    const viaSeller = await offersOf("p-milk");
    expect(viaSeller.map((o) => o.id)).toEqual([`${SELLER}_${AREA}_v-milk`, `zyppi_${AREA}_v-milk`]);
    await db.recursiveDelete(db.collection("offers"));
    await rebuildProductOffers("p-milk");
    expect(await offersOf("p-milk")).toEqual(viaSeller);
  });

  it("a stats.orders increment writes no offers, doesn't bump updatedAt, and queues the nightly re-rank", async () => {
    const offerTime = await updateTime(`offers/${SELLER}_${AREA}_v-milk`);
    const productUpdatedAt = (await db.doc("products/p-milk").get()).get("updatedAt");
    const before = sellerDoc();
    const after = sellerDoc({ stats: { orders: 121, cancelled: 0, lateAccepts: 0 } });
    await db.doc(`sellers/${SELLER}`).set(after);
    const logs = await rebuildLogs(() => handleSellerWrite(SELLER, before, after));
    expect(logs).toEqual([]);
    expect(await updateTime(`offers/${SELLER}_${AREA}_v-milk`)).toBe(offerTime);
    expect((await db.doc("products/p-milk").get()).get("updatedAt")).toEqual(productUpdatedAt);
    expect((await db.doc(`${RERANK_QUEUE}/${SELLER}`).get()).exists).toBe(true);
  });

  it("the nightly re-rank applies exact values (rating count) and clears the queue", async () => {
    const after = sellerDoc({ rating: { avg: 4.601, count: 41 } });
    await db.doc(`sellers/${SELLER}`).set(after);
    expect(await handleSellerWrite(SELLER, sellerDoc(), after)).toBe("queue");
    expect((await db.doc(`offers/${SELLER}_${AREA}_v-milk`).get()).get("ratingCount")).toBe(40);
    const out = await rerankQueuedSellers();
    expect(out).toMatchObject({ sellers: 1, products: 2, left: 0 });
    expect((await db.doc(`offers/${SELLER}_${AREA}_v-milk`).get()).get("ratingCount")).toBe(41);
    expect((await db.doc(`${RERANK_QUEUE}/${SELLER}`).get()).exists).toBe(false);
  });

  it("an isOnline toggle rebuilds that seller's offers, reading the stores once for the run", async () => {
    const after = sellerDoc({ isOnline: false });
    await db.doc(`sellers/${SELLER}`).set(after);
    const logs = await rebuildLogs(() => handleSellerWrite(SELLER, sellerDoc(), after));
    expect(logs).toHaveLength(1);
    const line = logs[0];
    expect(line).toMatchObject({ event: "offers.rebuild", trigger: "seller", sellerId: SELLER, productsRebuilt: 2 });
    // Context once: 1 area + 3 stores + config + offersContext version = 6,
    // plus the listings query (2); per product: product, listings, offers,
    // 2 sellers, stock rows.
    const perProduct = ((line.readsEstimate as number) - 6 - 2) / 2;
    expect(perProduct).toBeLessThanOrEqual(12);
    expect((await db.doc(`offers/${SELLER}_${AREA}_v-milk`).get()).exists).toBe(false); // an offline shop doesn't sell
    // Sima's two offers go; Zyppi's are rescored against the new cheapest.
    expect(line.offersWritten).toBeGreaterThanOrEqual(2);
  });

  it("a rank-only change writes rank without updatedAt; an areaBest change bumps it", async () => {
    const snap = await db.doc("products/p-milk").get();
    const goodRank = snap.get("rank");
    await db.doc("products/p-milk").update({ rank: { [AREA]: 0.01 }, updatedAt: FieldValue.delete() });
    const logs = await rebuildLogs(() => rebuildProductOffers("p-milk"));
    const after = await db.doc("products/p-milk").get();
    expect(after.get("rank")).toEqual(goodRank);
    expect(after.get("updatedAt")).toBeUndefined();
    expect(logs[0]).toMatchObject({ trigger: "product", productId: "p-milk", rankOnlyWrites: 1, updatedAtBumped: 0 });

    await db.doc("products/p-milk").update({ areaBest: {}, updatedAt: FieldValue.delete() });
    await rebuildProductOffers("p-milk");
    expect((await db.doc("products/p-milk").get()).get("updatedAt")).toBeInstanceOf(Timestamp);
  });

  // ---- QA D-1: version-checked context cache (the cache on, as in production)

  it("cache on: a hit costs one version read; a store edit elsewhere (version bump) is seen at the next rebuild", async () => {
    setRebuildContextCacheForTests(true);
    const sima = `offers/${SELLER}_${AREA}_v-milk`;
    // Prime this instance's cache.
    const first = await rebuildLogs(() => rebuildProductOffers("p-milk"));
    expect(first[0].readsEstimate).toBeGreaterThan(6);
    // A hit: product + listings + offers + sellers + stock, plus 1 version read (no areas / stores / config).
    const hit = await rebuildLogs(() => rebuildProductOffers("p-milk"));
    const miss = first[0].readsEstimate as number;
    expect(miss - (hit[0].readsEstimate as number)).toBe(6 - 1);

    // Another instance turns Sima's shop off (its stock no longer counts) and bumps the version.
    expect((await db.doc(sima).get()).get("inStock")).toBe(true);
    await db.doc(`stores/${SHOP}`).update({ isActive: false });
    // Without a bump this instance would keep the old stores for a minute:
    await rebuildProductOffers("p-milk");
    expect((await db.doc(sima).get()).get("inStock")).toBe(true);
    await bumpOffersContextVersion();
    await rebuildProductOffers("p-milk");
    expect((await db.doc(sima).get()).get("inStock")).toBe(false);
  });

  it("onStoreWritten bumps config/offersContext.version before rebuilding, and only for fields that matter", async () => {
    const version = async () => ((await db.doc(OFFERS_CONTEXT_DOC).get()).get("version") as number | undefined) ?? 0;
    const shop = { serviceAreaId: AREA, name: "Sima", isActive: true, sellerId: SELLER };
    expect(await handleStoreWrite(shop, { ...shop, name: "Sima Stores" })).toBe(false);
    expect(await version()).toBe(0);
    await db.doc(`stores/${SHOP}`).update({ isActive: false });
    expect(await handleStoreWrite(shop, { ...shop, isActive: false })).toBe(true);
    expect(await version()).toBe(1);
    expect((await db.doc(`offers/${SELLER}_${AREA}_v-milk`).get()).get("inStock")).toBe(false);
  });

  // ---- QA D-6 / D-7: nightly re-rank

  it("re-queueing keeps firstQueuedAt and moves at; the nightly takes the longest-waiting first", async () => {
    await queueSellerRerank(SELLER);
    const first = (await db.doc(`${RERANK_QUEUE}/${SELLER}`).get()).data()!;
    await new Promise((r) => setTimeout(r, 20));
    await queueSellerRerank(SELLER);
    const again = (await db.doc(`${RERANK_QUEUE}/${SELLER}`).get()).data()!;
    expect(again.firstQueuedAt).toEqual(first.firstQueuedAt);
    expect((again.at as Timestamp).toMillis()).toBeGreaterThan((first.at as Timestamp).toMillis());

    // "late" was re-queued most recently (newest `at`) but has waited longest.
    await db.doc(`${RERANK_QUEUE}/${SELLER}`).set({ sellerId: SELLER, at: Timestamp.fromMillis(1_000), firstQueuedAt: Timestamp.fromMillis(500) });
    await db.doc(`${RERANK_QUEUE}/late`).set({ sellerId: "late", at: Timestamp.fromMillis(9_000), firstQueuedAt: Timestamp.fromMillis(100) });
    const out = await rerankQueuedSellers({ maxSellers: 1 });
    expect(out).toMatchObject({ sellers: 1, left: 0 });
    expect((await db.doc(`${RERANK_QUEUE}/late`).get()).exists).toBe(false);
    expect((await db.doc(`${RERANK_QUEUE}/${SELLER}`).get()).exists).toBe(true);
  });

  it("a deadline already past (sellerDaily ran long) re-ranks nothing and leaves the queue", async () => {
    await queueSellerRerank(SELLER);
    const out = await rerankQueuedSellers({ deadlineMs: Date.now() - 1 });
    expect(out.sellers).toBe(0);
    expect((await db.doc(`${RERANK_QUEUE}/${SELLER}`).get()).exists).toBe(true);
  });

  it("one seller's failing rebuild is logged and kept queued; the others still run", async () => {
    // A corrupt product (variants isn't a list) makes its rebuild throw.
    await db.doc("products/p-bad").set({ name: "Bad", isActive: true, variants: "oops" });
    await db.doc(`listings/bad_${AREA}_v-bad`).set({ sellerId: "bad", serviceAreaId: AREA, productId: "p-bad", variantId: "v-bad", isActive: true });
    await db.doc(`${RERANK_QUEUE}/bad`).set({ sellerId: "bad", at: Timestamp.fromMillis(1), firstQueuedAt: Timestamp.fromMillis(1) });
    await queueSellerRerank(SELLER);
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      const out = await rerankQueuedSellers();
      expect(out).toMatchObject({ sellers: 1, failed: 1, left: 1 });
      expect(error).toHaveBeenCalledWith("offers.rerank seller failed", expect.objectContaining({ sellerId: "bad" }));
    } finally {
      error.mockRestore();
    }
    expect((await db.doc(`${RERANK_QUEUE}/bad`).get()).exists).toBe(true);
    expect((await db.doc(`${RERANK_QUEUE}/${SELLER}`).get()).exists).toBe(false);
  });
});

// ---------------------------------------------------------------- dispatch

const near = { lat: 23.333, lng: 86.362 };
const presence = (over: Record<string, unknown> = {}) => ({
  online: true,
  ...near,
  at: Timestamp.now(),
  posAt: Timestamp.now(),
  // Checked just now (an unchecked rider's ping always writes the slot check).
  slotCheckedAt: Timestamp.now(),
  slotEndsAt: null,
  activeOrderId: null,
  offerOrderId: null,
  activeReturnId: null,
  offerReturnId: null,
  ...over,
});
const rider = (id: string, p: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  db.doc(`riders/${id}`).set({ status: "approved", serviceAreaId: AREA, fullName: id, presence: p, ...over });
const order = (id: string) =>
  db.doc(`orders/${id}`).set({
    status: "placed",
    serviceAreaId: AREA,
    allocations: [{ storeId: STORE_A }],
    address: { lat: 23.34, lng: 86.37, area: "Ward 5", city: "Purulia" },
    payment: { method: "UPI" },
    items: [{ quantity: 1 }],
    tipPaise: 0,
  });

describe("dispatch: free riders outside the transaction (B7-2)", () => {
  beforeEach(() => resetData());

  it("offers to a free rider only; a rider with missing presence fields gets work after the backfill", async () => {
    await rider("r-busy", presence({ activeOrderId: "other" }));
    const { activeOrderId: _a, offerOrderId: _o, activeReturnId: _r, offerReturnId: _q, ...bare } = presence();
    await rider("r-missing", bare);
    await order("o1");
    expect(await offerOrder("o1")).toBeNull();
    expect((await db.doc("orders/o1").get()).get("dispatch")).toMatchObject({ state: "unassigned", attempts: 1 });

    const dry = await backfillPresence(db, { apply: false });
    expect(dry).toMatchObject({ scanned: 2, changed: 1, docs: 4 });
    expect((await db.doc("riders/r-missing").get()).get("presence.activeOrderId")).toBeUndefined();
    const applied = await backfillPresence(db, { apply: true });
    expect(applied).toMatchObject({ changed: 1, docs: 4 });
    expect((await backfillPresence(db, { apply: true })).changed).toBe(0);
    expect((await db.doc("riders/r-busy").get()).get("presence.activeOrderId")).toBe("other");

    const offered = await offerOrder("o1");
    expect(offered?.riderId).toBe("r-missing");
    expect((await db.doc("riders/r-missing").get()).get("presence.offerOrderId")).toBe("o1");
  });

  it("two orders racing for one free rider: exactly one gets the offer", async () => {
    await rider("r-only", presence());
    await order("o1");
    await order("o2");
    const results = await Promise.all([offerOrder("o1"), offerOrder("o2")]);
    expect(results.filter((r) => r?.riderId === "r-only")).toHaveLength(1);
    const held = (await db.doc("riders/r-only").get()).get("presence.offerOrderId");
    expect(["o1", "o2"]).toContain(held);
    const other = held === "o1" ? "o2" : "o1";
    expect((await db.doc(`orders/${other}`).get()).get("dispatch.state")).toBe("unassigned");
    expect((await db.collection("riders/r-only/offers").get()).size).toBe(1);
  });

  it("re-checks the pick as read in the transaction", async () => {
    await rider("r1", presence());
    const store = { lat: 23.3324, lng: 86.3617 };
    const cash = { collectPaise: 0, cashLimitPaise: 0 };
    const fresh = () => db.doc("riders/r1").get();
    expect(stillPickable(await fresh(), AREA, store, DEFAULT_RIDER_CONFIG.dispatch, [], Date.now(), cash)).toBe(true);
    await db.doc("riders/r1").update({ "presence.offerOrderId": "x" });
    expect(stillPickable(await fresh(), AREA, store, DEFAULT_RIDER_CONFIG.dispatch, [], Date.now(), cash)).toBe(false);
    await db.doc("riders/r1").update({ "presence.offerOrderId": null, "presence.online": false });
    expect(stillPickable(await fresh(), AREA, store, DEFAULT_RIDER_CONFIG.dispatch, [], Date.now(), cash)).toBe(false);
    expect(stillPickable(await fresh(), "other-area", store, DEFAULT_RIDER_CONFIG.dispatch, [], Date.now(), cash)).toBe(false);
  });

  it("riderSetOnline's null fill adds only missing fields, never over a job", async () => {
    await rider("r2", { online: false, activeOrderId: "o-held" });
    await fillFreePresenceNulls(await db.doc("riders/r2").get());
    expect((await db.doc("riders/r2").get()).get("presence")).toMatchObject({
      activeOrderId: "o-held",
      offerOrderId: null,
      activeReturnId: null,
      offerReturnId: null,
    });
    const t = await updateTime("riders/r2");
    await fillFreePresenceNulls(await db.doc("riders/r2").get());
    expect(await updateTime("riders/r2")).toBe(t); // nothing to do: no write
  });
});

// --------------------------------------------------------------- riderPing

describe("riderPing write-skip (B7-3)", () => {
  beforeEach(() => resetData());
  const ago = (ms: number) => Timestamp.fromMillis(Date.now() - ms);

  it("idle and still: no write within the heartbeat, and the rider stays pickable", async () => {
    await rider("r-idle", presence({ at: ago(30_000), posAt: ago(30_000) }));
    const t = await updateTime("riders/r-idle");
    const state = await run(riderPing, "r-idle", { lat: 23.33301, lng: 86.36201 });
    expect(state).toMatchObject({ online: true, activeOrderId: null });
    expect(await updateTime("riders/r-idle")).toBe(t);
    const store = { lat: 23.3324, lng: 86.3617 };
    const cash = { collectPaise: 0, cashLimitPaise: 0 };
    expect(stillPickable(await db.doc("riders/r-idle").get(), AREA, store, DEFAULT_RIDER_CONFIG.dispatch, [], Date.now(), cash)).toBe(true);
  });

  it("idle: writes once moved 25 m, or at the heartbeat (80 s at the default 180 s freshness)", async () => {
    await rider("r-move", presence({ at: ago(30_000), posAt: ago(30_000) }));
    await run(riderPing, "r-move", { lat: 23.3335, lng: 86.362 });
    expect((await db.doc("riders/r-move").get()).get("presence.lat")).toBe(23.3335);

    await rider("r-still", presence({ at: ago(70_000), posAt: ago(70_000) }));
    const t0 = await updateTime("riders/r-still");
    await run(riderPing, "r-still", near);
    expect(await updateTime("riders/r-still")).toBe(t0);

    await rider("r-beat", presence({ at: ago(85_000), posAt: ago(85_000) }));
    const t = await updateTime("riders/r-beat");
    await run(riderPing, "r-beat", near);
    expect(await updateTime("riders/r-beat")).not.toBe(t);
  });

  it("D3 config: at pingFreshSeconds 300 the idle heartbeat is 200 s (QA D-2)", async () => {
    await db.doc("config/riders").set({ dispatch: { pingFreshSeconds: 300 } });
    await rider("r-d3", presence({ at: ago(185_000), posAt: ago(185_000) }));
    const t = await updateTime("riders/r-d3");
    await run(riderPing, "r-d3", near);
    expect(await updateTime("riders/r-d3")).toBe(t);

    await rider("r-d3b", presence({ at: ago(205_000), posAt: ago(205_000) }));
    const t2 = await updateTime("riders/r-d3b");
    await run(riderPing, "r-d3b", near);
    expect(await updateTime("riders/r-d3b")).not.toBe(t2);
  });

  it("on a delivery: tracking written and the drop point saved; a still rider isn't re-tracked; moving is", async () => {
    await db.doc("orders/o-d").set({ status: "out_for_delivery", riderId: "r-d", address: { lat: 23.34, lng: 86.37 } });
    await rider("r-d", presence({ activeOrderId: "o-d", at: ago(30_000), posAt: ago(30_000) }));
    await run(riderPing, "r-d", near);
    const live = "orders/o-d/tracking/live";
    expect((await db.doc(live).get()).get("lat")).toBe(near.lat);
    expect((await db.doc("riders/r-d").get()).get("presence.drop")).toMatchObject({ orderId: "o-d", lat: 23.34, lng: 86.37 });

    // Still (5 m), 10 s later: presence is written (on a job), tracking isn't.
    await db.doc("riders/r-d").update({ "presence.at": ago(10_000), "presence.posAt": ago(10_000) });
    const t = await updateTime(live);
    await run(riderPing, "r-d", { lat: 23.33305, lng: 86.362 });
    expect(await updateTime(live)).toBe(t);
    expect((await db.doc("riders/r-d").get()).get("presence.lat")).toBe(23.33305);

    // Moved ~100 m: tracking again.
    await db.doc("riders/r-d").update({ "presence.at": ago(10_000), "presence.posAt": ago(10_000) });
    await run(riderPing, "r-d", { lat: 23.334, lng: 86.362 });
    expect((await db.doc(live).get()).get("lat")).toBe(23.334);
  });

  it("QA D-5: a rider online since before B7-2 (fields missing) is written, not skipped, and the nulls make them dispatchable", async () => {
    const { activeOrderId: _a, offerOrderId: _o, activeReturnId: _r, offerReturnId: _q, ...bare } = presence({ at: ago(30_000), posAt: ago(30_000) });
    await rider("r-old", bare);
    await order("o-old");
    expect(await offerOrder("o-old")).toBeNull(); // invisible to the free-rider query
    const t = await updateTime("riders/r-old");
    // Idle and still within the heartbeat: would be skipped, but fields are missing.
    await run(riderPing, "r-old", { lat: 23.33301, lng: 86.36201 });
    expect(await updateTime("riders/r-old")).not.toBe(t);
    expect((await db.doc("riders/r-old").get()).get("presence")).toMatchObject({
      lat: 23.33301,
      activeOrderId: null,
      offerOrderId: null,
      activeReturnId: null,
      offerReturnId: null,
    });
    expect((await offerOrder("o-old"))?.riderId).toBe("r-old");
  });

  it("QA D-5: the null fill never overwrites a job bound after the ping read the rider", async () => {
    await rider("r-race", { online: true, ...near });
    const stale = await db.doc("riders/r-race").get();
    await db.doc("riders/r-race").update({ "presence.offerOrderId": "o-new" }); // offerOrder, in between
    const how = await writeAcceptedPing(stale, { "presence.lat": 23.3331 }, ["activeOrderId", "offerOrderId", "activeReturnId", "offerReturnId"]);
    expect(how).toBe("conflict");
    const p = (await db.doc("riders/r-race").get()).get("presence");
    expect(p.offerOrderId).toBe("o-new");
    expect(p.lat).toBe(23.3331);
    expect(p.activeOrderId).toBeUndefined(); // filled by the next ping
  });

  it("before pickup nothing is tracked or saved (the order is read, as before)", async () => {
    await db.doc("orders/o-p").set({ status: "packed", riderId: "r-p", address: { lat: 23.34, lng: 86.37 } });
    await rider("r-p", presence({ activeOrderId: "o-p", at: ago(30_000), posAt: ago(30_000) }));
    await run(riderPing, "r-p", near);
    expect((await db.doc("orders/o-p/tracking/live").get()).exists).toBe(false);
    expect((await db.doc("riders/r-p").get()).get("presence.drop")).toBeUndefined();
  });
});

// ------------------------------------------------------- rider totals (B7-7)

describe("rider totals, backfill and incentives (B7-7, B7-9)", () => {
  beforeEach(() => resetData());

  it("addRiderTotals increments the day, week and month", async () => {
    const ref = db.doc("riders/r1");
    await ref.set({ status: "approved" });
    const at = { day: "2026-12-14", week: "2026-12-14" };
    // A delivery, then a tip-less trip credit, each in its own transaction.
    await db.runTransaction(async (tx) => {
      await tx.get(ref);
      addRiderTotals(tx, ref, at, { earnedPaise: 4000, deliveries: 1 });
    });
    await db.runTransaction(async (tx) => {
      await tx.get(ref);
      addRiderTotals(tx, ref, at, { earnedPaise: 1000 });
    });
    expect((await ref.collection("days").doc("2026-12-14").get()).data()).toMatchObject({ day: "2026-12-14", week: "2026-12-14", deliveries: 1, earnedPaise: 5000 });
    expect((await ref.collection("weeks").doc("2026-12-14").get()).data()).toMatchObject({ deliveries: 1, earnedPaise: 5000 });
    expect((await ref.collection("months").doc("2026-12").get()).data()).toMatchObject({ month: "2026-12", deliveries: 1, earnedPaise: 5000 });
  });

  it("the totals backfill: dry run writes nothing, apply sets the ledger's totals, a re-run changes nothing", async () => {
    const now = new Date("2026-12-14T06:30:00Z");
    const ledger = db.collection("riders/r1/earnings");
    await db.doc("riders/r1").set({ status: "approved", presence: { onlineMinutes: 1 } });
    await db.doc("riders/r1/days/2026-12-13").set({ day: "2026-12-13", onlineMinutes: 300 });
    await ledger.doc("a_order").set({ type: "order", amountPaise: 4000, day: "2026-12-13", week: "2026-12-07" });
    await ledger.doc("a_tip").set({ type: "tip", amountPaise: 1000, day: "2026-12-13", week: "2026-12-07" });
    await ledger.doc("b_order").set({ type: "order", amountPaise: 3000, day: "2026-12-14", week: "2026-12-14" });
    await ledger.doc("old").set({ type: "order", amountPaise: 9999, day: "2026-11-10", week: "2026-11-10" });

    const dry = await backfillRiderTotals(db, { apply: false, now });
    expect(dry).toMatchObject({ scanned: 1, changed: 1 });
    expect((await db.doc("riders/r1/days/2026-12-13").get()).get("deliveries")).toBeUndefined();

    const applied = await backfillRiderTotals(db, { apply: true, now });
    expect(applied.docs).toBe(dry.docs);
    expect((await db.doc("riders/r1/days/2026-12-13").get()).data()).toMatchObject({ onlineMinutes: 300, deliveries: 1, earnedPaise: 5000 });
    expect((await db.doc("riders/r1/weeks/2026-12-07").get()).data()).toMatchObject({ deliveries: 1, earnedPaise: 5000 });
    expect((await db.doc("riders/r1/months/2026-12").get()).data()).toMatchObject({ deliveries: 2, earnedPaise: 8000 });
    expect((await db.doc("riders/r1/months/2026-11").get()).exists).toBe(false); // partial month: not written
    expect((await backfillRiderTotals(db, { apply: true, now })).changed).toBe(0);
  });

  it("settleIncentives counts deliveries from riders' day totals, not the stats days", async () => {
    const now = new Date("2026-12-14T19:00:00Z"); // 15 Dec 00:30 IST
    const { day: today } = istDayAndWeek(now);
    expect(today).toBe("2026-12-15");
    await db.doc("riderOffers/daily").set({
      title: "Do 3 a day",
      description: "",
      kind: "daily_target",
      target: 3,
      rewardPaise: 5000,
      serviceAreaIds: [],
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      active: true,
    });
    await db.doc("riders/hit").set({ status: "approved", serviceAreaId: AREA, earningsBalancePaise: 0 });
    await db.doc("riders/miss").set({ status: "approved", serviceAreaId: AREA, earningsBalancePaise: 0 });
    await db.doc("riders/hit/days/2026-12-14").set({ day: "2026-12-14", deliveries: 3, earnedPaise: 12000 });
    await db.doc("riders/miss/days/2026-12-14").set({ day: "2026-12-14", deliveries: 2, earnedPaise: 8000 });
    await db.doc("stats/daily/days/2026-12-14").set({ day: "2026-12-14", deliveries: 99 });

    await settleIncentivesOn(now);
    expect((await db.doc("riders/hit/earnings/incentive_daily_2026-12-14").get()).get("amountPaise")).toBe(5000);
    expect((await db.doc("riders/miss/earnings/incentive_daily_2026-12-14").get()).exists).toBe(false);
    expect((await db.doc("riders/hit").get()).get("earningsBalancePaise")).toBe(5000);
    // The reward is counted in the day it is credited (the real clock), not as a delivery.
    const credited = istDayAndWeek(new Date()).day;
    const totals = (await db.doc(`riders/hit/days/${credited}`).get()).data()!;
    expect(totals.earnedPaise).toBe(credited === "2026-12-14" ? 12000 + 5000 : 5000);
    expect(totals.deliveries ?? 0).toBe(credited === "2026-12-14" ? 3 : 0);

    await settleIncentivesOn(now); // idempotent
    expect((await db.doc("riders/hit").get()).get("earningsBalancePaise")).toBe(5000);
  });

  it("QA D-4: in the week after deploy, the old ledger count still pays (larger of the two); after the cutover only day totals count", async () => {
    const now = new Date("2026-12-14T19:00:00Z"); // 15 Dec 00:30 IST: settles 14 Dec
    await db.doc("riderOffers/daily").set({
      title: "Do 3 a day",
      description: "",
      kind: "daily_target",
      target: 3,
      rewardPaise: 5000,
      serviceAreaIds: [],
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      active: true,
    });
    // 3 deliveries, only 1 of them after the deploy (in the day totals).
    const riderWithLedger = async (id: string) => {
      await db.doc(`riders/${id}`).set({ status: "approved", serviceAreaId: AREA, earningsBalancePaise: 0 });
      await db.doc(`riders/${id}/days/2026-12-14`).set({ day: "2026-12-14", deliveries: 1 });
      for (const n of [1, 2, 3]) {
        await db.doc(`riders/${id}/earnings/o${n}_order`).set({ type: "order", amountPaise: 4000, day: "2026-12-14", week: "2026-12-14" });
      }
    };
    await riderWithLedger("ledger");
    // A seller's ledger rows (also type "order") never count for riders.
    for (const n of [1, 2, 3]) {
      await db.doc(`sellers/s1/earnings/o${n}_order`).set({ type: "order", day: "2026-12-14", week: "2026-12-14", ledger: "seller" });
    }

    await settleIncentivesOn(now, { ledgerFallbackUntil: "2026-12-21" });
    expect((await db.doc("riders/ledger/earnings/incentive_daily_2026-12-14").get()).get("amountPaise")).toBe(5000);
    expect((await db.doc("riders/s1/earnings/incentive_daily_2026-12-14").get()).exists).toBe(false);

    await riderWithLedger("later");
    await settleIncentivesOn(now, { ledgerFallbackUntil: "2026-12-14" }); // cutover passed: day totals only (1 < 3)
    expect((await db.doc("riders/later/earnings/incentive_daily_2026-12-14").get()).exists).toBe(false);
  });
});
