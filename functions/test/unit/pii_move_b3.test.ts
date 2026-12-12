import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { nearAnyStore } from "../../src/dispatch/delivery";
import { orderStops } from "../../src/dispatch/earnings";
import { routeDistanceM } from "../../src/dispatch/pickups";
import { keepStoredOwnerFields, readSellerApplication, sellerApplicationProblems } from "../../src/marketplace/model";
import { sellerOrderView } from "../../src/marketplace/seller_orders";
import {
  buildOrderOps,
  legacyStatsCounted,
  lineAmounts,
  missingOpsFields,
  opsComplete,
  opsLineKey,
  payoutTotalsOf,
  sellerTotalsOf,
  stopPoint,
} from "../../src/orders/ops_model";
import { payoutDelta, payoutMayChange, payoutWanted, statsDeltas } from "../../src/stats/model";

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
