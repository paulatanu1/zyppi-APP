import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { nearAnyStore } from "../../src/dispatch/delivery";
import { orderStops } from "../../src/dispatch/earnings";
import { buildPickupStops, publicStops, routeDistanceM } from "../../src/dispatch/pickups";
import { sellerSummary } from "../../src/orders/quote";
import { keepStoredOwnerFields, readSellerApplication, sellerApplicationProblems } from "../../src/marketplace/model";
import { sellerOrderView } from "../../src/marketplace/seller_orders";
import {
  buildOrderOps,
  legacyStatsCounted,
  lineAmounts,
  missingOpsFields,
  opsComplete,
  opsLineConflicts,
  opsLineKey,
  payoutTotalsOf,
  sellerTotalsOf,
  stopPoint,
  withoutLineMoney,
} from "../../src/orders/ops_model";
import {
  type StatsDelta,
  countedHome,
  opsStatsCounted,
  payoutDelta,
  payoutMayChange,
  payoutMove,
  payoutWanted,
  rebuild,
  statsDeltas,
  statsHomeOf,
  storedHome,
} from "../../src/stats/model";

const placedAt = Timestamp.fromMillis(Date.parse("2026-12-01T06:00:00Z"));

/** An order as R1 writes it: old fields still on it. */
const order = (over: Record<string, unknown> = {}) => ({
  status: "placed",
  placedAt,
  serviceAreaId: "pur",
  totalPaise: 30000,
  itemTotalPaise: 30000,
  items: [
    { productId: "p1", variantId: "v1", sellerId: "sima", quantity: 2, pricePaise: 10000, payoutPaise: 9000, marginPaise: 1000 },
    { productId: "p2", variantId: "v2", sellerId: "zyppi", quantity: 1, pricePaise: 10000, payoutPaise: 0, marginPaise: 10000 },
  ],
  sellerTotals: { sima: { itemTotalPaise: 20000, payoutPaise: 18000 } },
  payoutTotalPaise: 18000,
  marginTotalPaise: 12000,
  pickups: {
    seller_sima: { seq: 1, storeName: "Sima", sellerId: "sima", otpRequired: true, status: "pending", items: [], address: "Station Rd", lat: 23.33, lng: 86.36, phone: "+919800022222" },
    zs: { seq: 2, storeName: "Zyppi", sellerId: null, otpRequired: false, status: "pending", items: [], address: null, lat: 23.34, lng: 86.37, phone: null },
  },
  pickupOrder: ["seller_sima", "zs"],
  ...over,
});

describe("orders/{id}/private/ops model (Batch 3)", () => {
  it("builds the ops doc from the old fields", () => {
    const ops = buildOrderOps(order(), { payoutPaise: 0, marginPaise: 0 });
    expect(ops.stops.seller_sima).toEqual({ address: "Station Rd", lat: 23.33, lng: 86.36, phone: "+919800022222" });
    expect(ops.lines[opsLineKey({ sellerId: "sima", productId: "p1", variantId: "v1" })]).toEqual({ payoutPaise: 9000, marginPaise: 1000 });
    expect(Object.keys(ops.lines)).toEqual(["sima|p1|v1", "zyppi|p2|v2"]);
    expect(ops.sellerTotals).toEqual({ sima: { itemTotalPaise: 20000, payoutPaise: 18000 } });
    expect([ops.payoutTotalPaise, ops.marginTotalPaise]).toEqual([18000, 12000]);
    expect(opsComplete(ops)).toBe(true);
    expect(missingOpsFields({ stops: {}, lines: {} })).toEqual(["sellerTotals", "payoutTotalPaise", "marginTotalPaise", "statsCounted"]);
  });

  it("keys lines by seller too: one variant from two sellers stays apart", () => {
    const ops = buildOrderOps(
      order({
        items: [
          { productId: "p1", variantId: "v1", sellerId: "sima", quantity: 1, pricePaise: 100, payoutPaise: 90, marginPaise: 10 },
          { productId: "p1", variantId: "v1", sellerId: "raju", quantity: 1, pricePaise: 100, payoutPaise: 80, marginPaise: 20 },
        ],
      }),
      { payoutPaise: 0, marginPaise: 0 },
    );
    expect(ops.lines).toEqual({ "sima|p1|v1": { payoutPaise: 90, marginPaise: 10 }, "raju|p1|v1": { payoutPaise: 80, marginPaise: 20 } });
  });

  it("legacy statsCounted: nothing for cancelled / unplaced orders, else the order's totals", () => {
    expect(legacyStatsCounted(order())).toEqual({ payoutPaise: 18000, marginPaise: 12000 });
    expect(legacyStatsCounted(order({ status: "cancelled" }))).toEqual({ payoutPaise: 0, marginPaise: 0 });
    expect(legacyStatsCounted(order({ placedAt: null }))).toEqual({ payoutPaise: 0, marginPaise: 0 });
    expect(legacyStatsCounted({ placedAt, status: "placed" })).toEqual({ payoutPaise: 0, marginPaise: 0 });
  });

  it("readers take ops first and fall back to the order's own fields", () => {
    const o = order();
    const ops = { sellerTotals: { sima: { itemTotalPaise: 1, payoutPaise: 2 } }, lines: { "sima|p1|v1": { payoutPaise: 7, marginPaise: 3 } }, payoutTotalPaise: 5, marginTotalPaise: 6 };
    expect(sellerTotalsOf(o, ops)).toEqual(ops.sellerTotals);
    expect(sellerTotalsOf(o, undefined)).toEqual(o.sellerTotals);
    expect(lineAmounts(o.items[0], ops)).toEqual({ payoutPaise: 7, marginPaise: 3 });
    // A line ops doesn't have (or no ops doc): the item's own.
    expect(lineAmounts(o.items[1], ops)).toEqual({ payoutPaise: 0, marginPaise: 10000 });
    expect(lineAmounts(o.items[0], null)).toEqual({ payoutPaise: 9000, marginPaise: 1000 });
    expect(payoutTotalsOf(o, ops)).toEqual({ payoutPaise: 5, marginPaise: 6 });
    expect(payoutTotalsOf(o, undefined)).toEqual({ payoutPaise: 18000, marginPaise: 12000 });
    expect(payoutTotalsOf({}, undefined)).toBeNull();
  });

  it("a stop's position: ops first, else the stop's own", () => {
    const scrubbed = { sellerId: "sima" }; // after Phase B
    expect(stopPoint("seller_sima", scrubbed, { stops: { seller_sima: { lat: 23.33, lng: 86.36 } } })).toEqual({ lat: 23.33, lng: 86.36 });
    expect(stopPoint("seller_sima", { lat: 23.1, lng: 86.1 }, null)).toEqual({ lat: 23.1, lng: 86.1 });
    expect(stopPoint("seller_sima", scrubbed, null)).toBeNull();
  });
});

describe("geofence and trip pay read stop positions from ops", () => {
  const scrubbed = () => {
    const o = order();
    for (const s of Object.values(o.pickups) as Record<string, unknown>[]) {
      delete s.lat;
      delete s.lng;
      delete s.address;
      delete s.phone;
    }
    return o;
  };
  const ops = buildOrderOps(order(), { payoutPaise: 0, marginPaise: 0 });

  it("nearAnyStore uses ops positions; dropped stops don't count", () => {
    const atSima = { lat: 23.3301, lng: 86.3601 };
    expect(nearAnyStore(order(), atSima)).toBe(true);
    expect(nearAnyStore(scrubbed(), atSima, ops)).toBe(true);
    expect(nearAnyStore(scrubbed(), { lat: 23.5, lng: 86.5 }, ops)).toBe(false);
    // Sima's stop dropped from the order (partial cancel) but still in an old ops copy.
    const dropped = scrubbed();
    delete (dropped.pickups as Record<string, unknown>).seller_sima;
    expect(nearAnyStore(dropped, atSima, ops)).toBe(false);
  });

  it("trip pay distances are unchanged when positions move to ops", () => {
    const customer = { lat: 23.35, lng: 86.38 };
    const old = routeDistanceM(orderStops(order()), customer);
    expect(old).toBeGreaterThan(0);
    expect(routeDistanceM(orderStops(scrubbed(), ops), customer)).toBeCloseTo(old, 6);
    expect(routeDistanceM(orderStops(order(), ops), customer)).toBeCloseTo(old, 6);
  });
});

describe("seller projection payout from ops", () => {
  it("takes payout per unit from ops lines, else from the items", () => {
    const o = order({ sellerStatus: { sima: "accepted" } });
    const ops = { lines: { "sima|p1|v1": { payoutPaise: 9500, marginPaise: 500 } } };
    const v = sellerOrderView(o, "sima", null, ops);
    expect(v.items).toEqual([expect.objectContaining({ productId: "p1", payoutPaise: 9500 })]);
    expect(v.payoutPaise).toBe(19000);
    expect(sellerOrderView(o, "sima").payoutPaise).toBe(18000);
    // After the scrub (no item payout) with ops: unchanged numbers.
    const scrubbed = { ...o, items: o.items.map(({ payoutPaise: _p, marginPaise: _m, ...rest }) => rest) };
    const full = buildOrderOps(o, { payoutPaise: 0, marginPaise: 0 });
    expect(sellerOrderView(scrubbed, "sima", null, full)).toEqual(sellerOrderView(o, "sima"));
  });
});

describe("stats payout / margin from ops (current − statsCounted)", () => {
  it("wants nothing for cancelled orders, else the totals", () => {
    const totals = { payoutPaise: 18000, marginPaise: 12000 };
    expect(payoutWanted(order(), totals)).toEqual(totals);
    expect(payoutWanted(order({ status: "cancelled" }), totals)).toEqual({ payoutPaise: 0, marginPaise: 0 });
    expect(payoutWanted(undefined, totals)).toEqual({ payoutPaise: 0, marginPaise: 0 });
    expect(payoutDelta(totals, totals)).toBeNull();
    expect(payoutDelta({ payoutPaise: 9000, marginPaise: 11000 }, totals)).toEqual({ payoutPaise: -9000, marginPaise: -1000 });
  });

  it("reads ops only on writes that can change payout", () => {
    const o = order();
    expect(payoutMayChange(undefined, o)).toBe(true);
    expect(payoutMayChange(o, { ...o, riderStage: "at_store" })).toBe(false);
    expect(payoutMayChange(o, { ...o, status: "packed" })).toBe(false);
    expect(payoutMayChange(o, { ...o, status: "cancelled" })).toBe(true);
    expect(payoutMayChange(o, { ...o, items: o.items.slice(1) })).toBe(true);
  });

  it("leaves the order's own payout fields out when ops counts them", () => {
    const counts = statsDeltas(undefined, order(), false)[0].counts;
    expect(counts.payoutPaise).toBeUndefined();
    expect(counts.gmvPaise).toBe(30000);
    const withExtra = statsDeltas(undefined, order(), false, { day: "2026-12-01", areaId: "pur", counts: { payoutPaise: 5, marginPaise: 6 } });
    expect(withExtra.map((d) => [d.path, d.counts.payoutPaise])).toEqual([
      ["daily/days/2026-12-01", 5],
      ["areas/days/pur_2026-12-01", 5],
    ]);
    // The old counting (orders without ops) is unchanged.
    expect(statsDeltas(undefined, order())[0].counts.payoutPaise).toBe(18000);
  });
});

describe("seller application: blank means keep during the transition (D5)", () => {
  const pin = { lat: 23.3322, lng: 86.3616 };
  const photo = (n: string) => ({ path: `sellers/u1/kyc/${n}.jpg`, ...pin, takenAt: "2026-11-01T10:00:00Z" });
  const stored = {
    owner: { pan: "ABCDE1234F", aadhaarLast4: "4321", email: "sima@example.com", docs: { selfie: photo("selfie"), signature: { path: "sellers/u1/kyc/sig.png", lat: null, lng: null, takenAt: null } } },
    payout: { method: "upi", upiId: "sima@okaxis" },
  };
  // What an old seller app sends once the main doc no longer has them.
  const oldApp = readSellerApplication(
    {
      ownerName: "Sima Kumari", phone: "9800022222", shopName: "Sima General Store", shopCategory: "stationery",
      address: "Station Road, Purulia 723101", ...pin, serviceAreaId: "purulia", hours: { open: "08:00", close: "21:30" },
      model: "supply", fulfilment: "seller_shop",
      docs: { shopPhoto1: photo("shop1") },
      payout: null,
    },
    "u1",
  );

  it("fills blank PAN / Aadhaar / email, merges docs per key and keeps the payout", () => {
    const { app, payoutFromRequest } = keepStoredOwnerFields(oldApp, stored);
    expect([app.pan, app.aadhaarLast4, app.email]).toEqual(["ABCDE1234F", "4321", "sima@example.com"]);
    expect(Object.keys(app.docs).sort()).toEqual(["selfie", "shopPhoto1", "signature"]);
    expect(app.payout).toEqual({ method: "upi", upiId: "sima@okaxis" });
    expect(payoutFromRequest).toBe(false);
    expect(sellerApplicationProblems(app, true, new Date("2026-12-12T00:00:00Z"))).toEqual([]);
  });

  it("a value sent wins; the old main-doc fields count when private/owner is missing", () => {
    const sent = { ...oldApp, pan: "FGHIJ5678K", payout: { method: "upi" as const, upiId: "new@ybl" } };
    const { app, payoutFromRequest } = keepStoredOwnerFields(sent, { main: { pan: "ABCDE1234F", email: "old@x.in" }, payout: stored.payout });
    expect(app.pan).toBe("FGHIJ5678K");
    expect(app.email).toBe("old@x.in");
    expect(app.payout).toEqual({ method: "upi", upiId: "new@ybl" });
    expect(payoutFromRequest).toBe(true);
  });
});

describe("R2: the order carries no stop contacts and no money", () => {
  const stores = new Map([
    ["seller_sima", { id: "seller_sima", name: "Sima", sellerId: "sima", address: "Station Rd", lat: 23.33, lng: 86.36, phone: "+919800022222" }],
    ["zs", { id: "zs", name: "Zyppi", sellerId: null, address: null, lat: 23.34, lng: 86.37, phone: null }],
  ]);
  const allocations = [
    { storeId: "seller_sima", productId: "p1", variantId: "v1", name: "Ghee", unit: "1 L", take: 2 },
    { storeId: "zs", productId: "p2", variantId: "v2", name: "Rice", unit: "5 kg", take: 1 },
  ];

  it("the public stop map keeps seq, storeName, sellerId, items, status, otpRequired only", () => {
    const { stops } = buildPickupStops(allocations, stores, { lat: 23.35, lng: 86.38 });
    const pub = publicStops(stops);
    expect(Object.keys(pub).sort()).toEqual(["seller_sima", "zs"]);
    for (const s of Object.values(pub)) {
      expect(Object.keys(s).sort()).toEqual(["items", "otpRequired", "sellerId", "seq", "status", "storeName"]);
    }
    expect(pub.seller_sima).toMatchObject({ storeName: "Sima", sellerId: "sima", otpRequired: true, status: "pending" });
    // ops still gets the full data from the same stops.
    expect(buildOrderOps({ pickups: stops }, { payoutPaise: 0, marginPaise: 0 }).stops.seller_sima).toEqual({
      address: "Station Rd", lat: 23.33, lng: 86.36, phone: "+919800022222",
    });
  });

  it("sellerIds stay on the order; totals go to ops; items lose payout / margin", () => {
    const o = order();
    const summary = sellerSummary(o.items as never);
    expect(summary.sellerIds).toEqual(["sima"]);
    const ops = buildOrderOps({ items: o.items, ...summary }, { payoutPaise: 0, marginPaise: 0 });
    expect([ops.payoutTotalPaise, ops.marginTotalPaise]).toEqual([18000, 12000]);
    expect(ops.sellerTotals).toEqual({ sima: { itemTotalPaise: 20000, payoutPaise: 18000 } });
    const pub = o.items.map(withoutLineMoney);
    expect(pub[0]).toEqual({ productId: "p1", variantId: "v1", sellerId: "sima", quantity: 2, pricePaise: 10000 });
    // The seller projection reads the same payout from ops.
    expect(sellerOrderView({ ...o, items: pub, sellerStatus: { sima: "accepted" } }, "sima", null, ops).payoutPaise).toBe(18000);
  });
});

describe("QA D7: duplicate ops line keys", () => {
  const line = (sellerId: string, payoutPaise: number, marginPaise: number) => ({ productId: "p1", variantId: "v1", sellerId, payoutPaise, marginPaise });

  it("flags only a key shared with different per-unit amounts", () => {
    expect(opsLineConflicts([line("sima", 90, 10), line("raju", 80, 20)])).toEqual([]);
    expect(opsLineConflicts([line("sima", 90, 10), line("sima", 90, 10)])).toEqual([]);
    expect(opsLineConflicts([line("sima", 90, 10), line("sima", 85, 10)])).toEqual(["sima|p1|v1"]);
    expect(opsLineConflicts([line("sima", 90, 10), line("sima", 90, 15), line("sima", 70, 5)])).toEqual(["sima|p1|v1"]);
    // Scrubbed items (no amounts) can't conflict.
    expect(opsLineConflicts([{ productId: "p1", variantId: "v1", sellerId: "sima" }, line("sima", 90, 10)])).toEqual([]);
    expect(opsLineConflicts(undefined)).toEqual([]);
  });
});

describe("QA D2: statsCounted.home and the defensive home move", () => {
  const A = { day: "2026-12-01", areaId: "pur" };
  const B = { day: "2026-12-02", areaId: "pur" };
  const C = { day: "2026-12-01", areaId: "bnk" };

  it("same home: one delta, saved with the home", () => {
    expect(payoutMove({ payoutPaise: 9000, marginPaise: 1000 }, { payoutPaise: 18000, marginPaise: 2000 }, A, A)).toEqual({
      extras: [{ ...A, counts: { payoutPaise: -9000, marginPaise: -1000 } }],
      save: { payoutPaise: 9000, marginPaise: 1000, home: A },
    });
    expect(payoutMove({ payoutPaise: 5, marginPaise: 1 }, { payoutPaise: 5, marginPaise: 1 }, A, A)).toEqual({ extras: [], save: null });
  });

  it("moved day or area: −counted at the old home, +wanted at the new", () => {
    const counted = { payoutPaise: 18000, marginPaise: 2000 };
    for (const to of [B, C]) {
      expect(payoutMove(counted, counted, A, to)).toEqual({
        extras: [
          { ...A, counts: { payoutPaise: -18000, marginPaise: -2000 } },
          { ...to, counts: { payoutPaise: 18000, marginPaise: 2000 } },
        ],
        save: { ...counted, home: to },
      });
    }
    // Moved and cancelled at once: only the withdrawal.
    expect(payoutMove({ payoutPaise: 0, marginPaise: 0 }, counted, A, B).extras).toEqual([{ ...A, counts: { payoutPaise: -18000, marginPaise: -2000 } }]);
  });

  it("a missing home is the current home; no home at all changes nothing", () => {
    const o = order();
    expect(statsHomeOf(o)).toEqual(A);
    expect(storedHome(undefined)).toBeNull();
    expect(storedHome({ day: "2026-12-01" })).toEqual({ day: "2026-12-01", areaId: null });
    expect(payoutMove({ payoutPaise: 1, marginPaise: 0 }, { payoutPaise: 0, marginPaise: 0 }, null, A).extras).toEqual([{ ...A, counts: { payoutPaise: 1, marginPaise: 0 } }]);
    expect(payoutMove({ payoutPaise: 1, marginPaise: 0 }, { payoutPaise: 0, marginPaise: 0 }, null, null)).toEqual({ extras: [], save: null });
  });

  it("statsDeltas takes a list of extras (both homes)", () => {
    const counted = { payoutPaise: 100, marginPaise: 10 };
    const { extras } = payoutMove(counted, counted, A, B);
    const paths = statsDeltas(undefined, undefined, false, extras).map((d) => [d.path, d.counts.payoutPaise]);
    expect(paths).toEqual([
      ["daily/days/2026-12-01", -100],
      ["areas/days/pur_2026-12-01", -100],
      ["daily/days/2026-12-02", 100],
      ["areas/days/pur_2026-12-02", 100],
    ]);
  });
});

describe("QA D4: rebuild counts payout from ops, like the trigger", () => {
  const sum = (deltas: StatsDelta[][]) => {
    const t = new Map<string, number>();
    for (const list of deltas) for (const d of list) t.set(d.path, (t.get(d.path) ?? 0) + Number(d.counts.payoutPaise ?? 0));
    return t;
  };

  it("an R2 order (no money on it) counts its ops totals; an order without ops keeps the old counting", () => {
    const r2 = { ...order(), items: order().items.map(withoutLineMoney) } as Record<string, unknown>;
    delete r2.sellerTotals;
    delete r2.payoutTotalPaise;
    delete r2.marginTotalPaise;
    const ops = { payoutTotalPaise: 18000, marginTotalPaise: 12000 };
    const legacy = order({ payoutTotalPaise: 5000, marginTotalPaise: 700 });
    const docs = rebuild(new Map([["r2", r2], ["old", legacy]]), new Map([["r2", ops]]));
    const day = docs.get("daily/days/2026-12-01")!.counts;
    expect([day.payoutPaise, day.marginPaise]).toEqual([23000, 12700]);
    expect(docs.get("areas/days/pur_2026-12-01")!.counts.payoutPaise).toBe(23000);
    // Without the ops map the R2 order's payout would be lost: the reason for D4.
    expect(rebuild([r2, legacy]).get("daily/days/2026-12-01")!.counts.payoutPaise).toBe(5000);

    // Trigger: create (statsCounted 0 → wanted) gives the same numbers.
    const counted = opsStatsCounted(r2, ops);
    const { extras } = payoutMove(counted, { payoutPaise: 0, marginPaise: 0 }, null, statsHomeOf(r2));
    const trigger = sum([statsDeltas(undefined, r2, false, extras), statsDeltas(undefined, legacy)]);
    expect(trigger.get("daily/days/2026-12-01")).toBe(23000);
    expect(counted).toEqual({ payoutPaise: 18000, marginPaise: 12000, home: { day: "2026-12-01", areaId: "pur" } });
  });

  it("a cancelled ops order counts nothing for payout", () => {
    const docs = rebuild(new Map([["c", order({ status: "cancelled" })]]), new Map([["c", { payoutTotalPaise: 18000, marginTotalPaise: 1 }]]));
    expect(docs.get("daily/days/2026-12-01")!.counts.payoutPaise).toBeUndefined();
    expect(opsStatsCounted(order({ status: "cancelled" }), { payoutTotalPaise: 18000 })).toMatchObject({ payoutPaise: 0, marginPaise: 0 });
  });
});

describe("countedHome (QA L1)", () => {
  const now = { day: "2026-12-02", areaId: "pur" };
  it("prefers the stored home, then the pre-event home, then the current one", () => {
    expect(countedHome({ day: "2026-11-30", areaId: "x" }, order(), now)).toEqual({ day: "2026-11-30", areaId: "x" });
    expect(countedHome(undefined, order(), now)).toEqual(statsHomeOf(order()));
    expect(countedHome({}, order({ placedAt: null }), now)).toEqual(now);
    expect(countedHome(undefined, undefined, null)).toBeNull();
  });
});
