import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { missingPresenceNulls, totalsFromLedger, totalsWindow } from "../../scripts/backfill_b7_lib";
import { changedPairs } from "../../src/customer/store_data";
import { sweepRetryDue } from "../../src/dispatch/dispatch";
import {
  IDLE_HEARTBEAT_MAX_MS,
  IDLE_PING_GAP_MS,
  clientIdleHeartbeatMs,
  idleHeartbeatMs,
  idlePingSkippable,
  readDrop,
  trackingSkippable,
} from "../../src/dispatch/model";
import { isRiderDayPath, periodDays } from "../../src/dispatch/pay";
import { ZYPPI_SELLER } from "../../src/marketplace/offers";
import { sellerChangeAction } from "../../src/marketplace/offers_sync";
import { DEFAULT_MARKETPLACE_CONFIG as CFG, sellerRankKey } from "../../src/marketplace/ranking";
import { ttlCache } from "../../src/shared/ttl_cache";

// Batch 7 (cost): the pure parts of B7-1, B7-2, B7-3, B7-7 and B7-9.

/** A seller doc as Firestore holds it. */
const sellerDoc = (over: Record<string, unknown> = {}) => ({
  shopName: "Sima Store",
  status: "approved",
  model: "subscription",
  fulfilment: "seller_shop",
  isOnline: true,
  rating: { avg: 4.6, count: 40 },
  stats: { orders: 120, cancelled: 0, lateAccepts: 0 },
  subscription: { status: "active" },
  compliance: { fssaiExpired: false },
  ...over,
});

describe("sellerRankKey / sellerChangeAction (B7-1b, D1)", () => {
  it("an order-count change with no bad orders doesn't rebuild; it queues the nightly re-rank", () => {
    const before = sellerDoc();
    const after = sellerDoc({ stats: { orders: 121, cancelled: 0, lateAccepts: 0 } });
    expect(sellerChangeAction("sima", before, after, CFG)).toBe("queue");
  });

  it("crossing a 0.01 step in the Bayesian rating rebuilds", () => {
    // bayes(4.6, 40) = (20·4 + 4.6·40)/60 = 4.4 → 4.40; a run of 1★ reviews moves it.
    const before = sellerDoc();
    const after = sellerDoc({ rating: { avg: 4.2, count: 45 } });
    expect(sellerChangeAction("sima", before, after, CFG)).toBe("rebuild");
  });

  it("a small rating move inside the rounding only queues", () => {
    // bayes(4.6,40)=4.4000; bayes(4.601,40)=4.4007: both 4.40, shown 4.6 both.
    const before = sellerDoc();
    const after = sellerDoc({ rating: { avg: 4.601, count: 40 } });
    expect(sellerChangeAction("sima", before, after, CFG)).toBe("queue");
  });

  it("a bad order moves reliability past 0.01 and rebuilds", () => {
    const before = sellerDoc({ stats: { orders: 20, cancelled: 0, lateAccepts: 0 } });
    const after = sellerDoc({ stats: { orders: 20, cancelled: 1, lateAccepts: 0 } });
    expect(sellerChangeAction("sima", before, after, CFG)).toBe("rebuild");
  });

  it("online, status, subscription, fulfilment, licence and name rebuild at once", () => {
    const b = sellerDoc();
    for (const over of [
      { isOnline: false },
      { status: "suspended" },
      { subscription: { status: "expired" } },
      { fulfilment: "zyppi_store" },
      { compliance: { fssaiExpired: true } },
      { shopName: "Sima Mart" },
    ]) {
      expect(sellerChangeAction("sima", b, sellerDoc(over), CFG)).toBe("rebuild");
    }
  });

  it("other fields change nothing; create and delete rebuild", () => {
    expect(sellerChangeAction("sima", sellerDoc(), sellerDoc({ phone: "+91 98" }), CFG)).toBe("none");
    expect(sellerChangeAction("sima", sellerDoc(), sellerDoc({ compliance: { fssaiExpired: false, note: "x" } }), CFG)).toBe("none");
    expect(sellerChangeAction("sima", undefined, sellerDoc(), CFG)).toBe("rebuild");
    expect(sellerChangeAction("sima", sellerDoc(), undefined, CFG)).toBe("rebuild");
  });

  it("Zyppi's own doc rebuilds only on name / status, never queues", () => {
    expect(sellerChangeAction("zyppi", sellerDoc(), sellerDoc({ stats: { orders: 999 } }), CFG)).toBe("none");
    expect(sellerChangeAction("zyppi", sellerDoc(), sellerDoc({ status: "paused" }), CFG)).toBe("rebuild");
  });

  it("the key is null for no seller and stable for the same input", () => {
    expect(sellerRankKey(undefined, CFG)).toBeNull();
    expect(sellerRankKey(ZYPPI_SELLER, CFG)).toBe(sellerRankKey({ ...ZYPPI_SELLER }, CFG));
  });
});

describe("ttlCache", () => {
  it("serves the value for the TTL, then loads again; peek never loads", async () => {
    let loads = 0;
    const c = ttlCache(60_000, async () => ++loads, () => true);
    expect(c.peek(0)).toBeUndefined();
    expect(await c.get(0)).toBe(1);
    expect(await c.get(59_999)).toBe(1);
    expect(c.peek(59_999)).toBe(1);
    expect(await c.get(60_000)).toBe(2);
    c.set(7, 61_000);
    expect(await c.get(61_000)).toBe(7);
    c.clear();
    expect(c.peek(61_000)).toBeUndefined();
  });

  it("disabled (the emulator), it always loads and stores nothing", async () => {
    let loads = 0;
    const c = ttlCache(60_000, async () => ++loads, () => false);
    await c.get(0);
    await c.get(1);
    c.set(9, 2);
    expect(loads).toBe(2);
    expect(c.peek(3)).toBeUndefined();
  });
});

describe("riderPing write-skip (B7-3)", () => {
  const home = { lat: 23.3324, lng: 86.3617 };
  const near = { lat: 23.3325, lng: 86.3618 }; // ~15 m
  const far = { lat: 23.3334, lng: 86.3617 }; // ~110 m
  const base = { busy: false, prev: home, next: near, posAtMs: 0, nowMs: 60_000, heartbeatMs: 120_000, pending: false, slotDue: false };

  it("heartbeat: min(240 s, pingFreshSeconds − 100 s, client heartbeat − 30 s) (D3, QA D-2)", () => {
    expect(idleHeartbeatMs(300)).toBe(200_000);
    expect(idleHeartbeatMs(180)).toBe(80_000);
    expect(idleHeartbeatMs(900)).toBe(220_000); // client 250 s − 30 s
    expect(idleHeartbeatMs(110)).toBe(10_000);
    expect(idleHeartbeatMs(100)).toBe(0);
    expect(idleHeartbeatMs(60)).toBe(0);
    expect(idleHeartbeatMs(900)).toBeLessThanOrEqual(IDLE_HEARTBEAT_MAX_MS);
  });

  it("client heartbeat mirrors the rider app: clamp(fresh − 50 s, 60 s, 250 s)", () => {
    expect(clientIdleHeartbeatMs(60)).toBe(60_000);
    expect(clientIdleHeartbeatMs(180)).toBe(130_000);
    expect(clientIdleHeartbeatMs(300)).toBe(250_000);
    expect(clientIdleHeartbeatMs(900)).toBe(250_000);
  });

  it("an idle rider standing still within the heartbeat isn't written", () => {
    expect(idlePingSkippable(base)).toBe(true);
  });

  it("writes once moved 25 m, at the heartbeat, on a job, with a pending fix or slot check, or with no saved point", () => {
    expect(idlePingSkippable({ ...base, next: far })).toBe(false);
    expect(idlePingSkippable({ ...base, nowMs: 120_000 })).toBe(false);
    expect(idlePingSkippable({ ...base, busy: true })).toBe(false);
    expect(idlePingSkippable({ ...base, pending: true })).toBe(false);
    expect(idlePingSkippable({ ...base, slotDue: true })).toBe(false);
    expect(idlePingSkippable({ ...base, prev: null })).toBe(false);
    expect(idlePingSkippable({ ...base, posAtMs: null })).toBe(false);
    expect(idlePingSkippable({ ...base, heartbeatMs: 0 })).toBe(false);
  });

  it("every fresh 60–900: the window is at least 30 s under the new app's heartbeat", () => {
    for (let fresh = 60; fresh <= 900; fresh++) {
      expect(idleHeartbeatMs(fresh)).toBeLessThanOrEqual(clientIdleHeartbeatMs(fresh) - 30_000);
    }
  });

  it("every fresh 60–900: an old APK pinging every 60 s (+10 s late) stays fresh with 30 s to spare", () => {
    // The last write before a skip run is at most window + 60 s gap + 10 s
    // late old; it must stay clearly under pingFreshSeconds (QA D-2).
    for (let fresh = 60; fresh <= 900; fresh++) {
      const hb = idleHeartbeatMs(fresh);
      if (hb === 0) continue; // never skips: every ping writes
      const oldest = hb + IDLE_PING_GAP_MS + 10_000;
      expect(oldest).toBeLessThanOrEqual(fresh * 1000 - 30_000);
    }
    // The skip is really on at the shipped settings.
    expect(idleHeartbeatMs(180)).toBeGreaterThan(0);
    expect(idleHeartbeatMs(300)).toBeGreaterThan(0);
  });

  it("tracking: skipped under 15 m and 60 s; written otherwise or with no last write", () => {
    const last = { ...home, atMs: 0 };
    expect(trackingSkippable(last, near, 30_000)).toBe(false); // ~15.5 m: moved
    expect(trackingSkippable(last, { lat: 23.33245, lng: 86.3617 }, 30_000)).toBe(true); // ~5.5 m
    expect(trackingSkippable(last, { lat: 23.33245, lng: 86.3617 }, 60_000)).toBe(false);
    expect(trackingSkippable(last, far, 10_000)).toBe(false);
    expect(trackingSkippable(null, home, 10_000)).toBe(false);
  });

  it("reads the saved drop point only for the active order", () => {
    const raw = { orderId: "o1", lat: 23.4, lng: 86.4, tLat: 23.3, tLng: 86.3, tAt: Timestamp.fromMillis(5_000) };
    expect(readDrop(raw, "o1")).toEqual({ lat: 23.4, lng: 86.4, last: { lat: 23.3, lng: 86.3, atMs: 5_000 } });
    expect(readDrop(raw, "o2")).toBeNull();
    expect(readDrop({ orderId: "o1", lat: 23.4, lng: 86.4 }, "o1")).toEqual({ lat: 23.4, lng: 86.4, last: null });
    expect(readDrop(null, "o1")).toBeNull();
  });
});

describe("sweepRetryDue (B7-2)", () => {
  const at = (ms: number, attempts?: number) => ({ updatedAt: Timestamp.fromMillis(ms), ...(attempts ? { attempts } : {}) });

  it("orders without attempts (or a time) are due, as before", () => {
    expect(sweepRetryDue(undefined, 0)).toBe(true);
    expect(sweepRetryDue(at(0), 1_000)).toBe(true);
    expect(sweepRetryDue({ attempts: 3 }, 1_000)).toBe(true);
  });

  it("waits 1, 2, 4 then 5 minutes after each failed attempt (5 s slack for the 1-minute sweep)", () => {
    expect(sweepRetryDue(at(0, 1), 54_000)).toBe(false);
    expect(sweepRetryDue(at(0, 1), 55_000)).toBe(true);
    expect(sweepRetryDue(at(0, 2), 100_000)).toBe(false);
    expect(sweepRetryDue(at(0, 2), 120_000)).toBe(true);
    expect(sweepRetryDue(at(0, 3), 200_000)).toBe(false);
    expect(sweepRetryDue(at(0, 3), 240_000)).toBe(true);
    expect(sweepRetryDue(at(0, 9), 290_000)).toBe(false);
    expect(sweepRetryDue(at(0, 9), 300_000)).toBe(true);
    expect(sweepRetryDue(at(0, 500), 300_000)).toBe(true);
  });
});

describe("incentives from day totals (B7-9, F10)", () => {
  it("a daily offer reads its day; a weekly one Monday to Sunday", () => {
    expect(periodDays("daily_target", "2026-12-14")).toEqual(["2026-12-14"]);
    expect(periodDays("weekly_target", "2026-12-07")).toEqual([
      "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13",
    ]);
  });

  it("counts only riders' day docs, not the stats `days` collections", () => {
    expect(isRiderDayPath("riders/r1/days/2026-12-14")).toBe(true);
    expect(isRiderDayPath("stats/daily/days/2026-12-14")).toBe(false);
    expect(isRiderDayPath("stats/areas/days/a1_2026-12-14")).toBe(false);
  });
});

describe("changedPairs (B7-9, F13)", () => {
  it("keeps only new or different lists (order counts)", () => {
    const pairs = new Map([
      ["a", ["b", "c"]],
      ["b", ["a"]],
      ["c", ["a", "b"]],
      ["d", ["a"]],
    ]);
    const before = new Map<string, unknown>([
      ["a", ["b", "c"]],
      ["b", ["a", "c"]],
      ["c", ["b", "a"]],
    ]);
    expect(changedPairs(pairs, before).map(([id]) => id)).toEqual(["b", "c", "d"]);
  });
});

describe("B7 backfill helpers", () => {
  it("names the free-rider presence fields a doc lacks", () => {
    expect(missingPresenceNulls({ presence: { online: true, activeOrderId: null, offerOrderId: "o1" } })).toEqual([
      "activeReturnId",
      "offerReturnId",
    ]);
    expect(missingPresenceNulls(undefined)).toHaveLength(4);
  });

  it("the totals window starts on a Monday, covers the month and the last 8 days", () => {
    // 2026-12-14 (Mon) 12:00 IST: month start 12-01 (Tue) → Monday 11-30.
    const w = totalsWindow(new Date("2026-12-14T06:30:00Z"));
    expect(w.from).toBe("2026-11-30");
    expect(w.to).toBe("2026-12-14");
    expect(w.weeks).toEqual(["2026-11-30", "2026-12-07", "2026-12-14"]);
    expect(w.months).toEqual(["2026-12"]); // November is partial: not written
    // 2026-12-03: 8 days back is 11-25 (Wed) → Monday 11-23.
    expect(totalsWindow(new Date("2026-12-03T06:30:00Z")).from).toBe("2026-11-23");
  });

  it("sums the ledger as addRiderTotals does: every amount, deliveries = order rows", () => {
    const t = totalsFromLedger([
      { type: "order", amountPaise: 4000, day: "2026-12-14", week: "2026-12-14" },
      { type: "tip", amountPaise: 1000, day: "2026-12-14", week: "2026-12-14" },
      { type: "adjustment", amountPaise: -500, day: "2026-12-13", week: "2026-12-07" },
      { type: "incentive", amountPaise: 2000, day: "2026-12-13" },
    ]);
    expect(t.days.get("2026-12-14")).toEqual({ deliveries: 1, earnedPaise: 5000 });
    expect(t.days.get("2026-12-13")).toEqual({ deliveries: 0, earnedPaise: 1500 });
    expect(t.weeks.get("2026-12-07")).toEqual({ deliveries: 0, earnedPaise: 1500 });
    expect(t.months.get("2026-12")).toEqual({ deliveries: 1, earnedPaise: 6500 });
  });
});

describe("duty selfie retention (D5 amendment)", async () => {
  const { DUTY_SELFIE_RETENTION_MS, dutySelfieExpired, resumeOffset } = await import("../../src/dispatch/selfie_cleanup");
  const now = Date.parse("2026-12-14T00:00:00Z");
  const cutoff = now - DUTY_SELFIE_RETENTION_MS;
  const old = new Date(cutoff - 1).toISOString();
  const recent = new Date(cutoff + 1).toISOString();

  it("deletes only riders/{uid}/duty/{file} older than 90 days", () => {
    expect(DUTY_SELFIE_RETENTION_MS).toBe(90 * 86_400_000);
    expect(dutySelfieExpired("riders/r1/duty/1732262400000.jpg", old, cutoff)).toBe(true);
    expect(dutySelfieExpired("riders/r1/duty/1732262400000.jpg", recent, cutoff)).toBe(false);
  });

  it("never matches KYC or any other path, whatever its age", () => {
    for (const name of [
      "riders/r1/kyc/selfie-1732262400000.jpg",
      "riders/r1/kyc/duty-1.jpg",
      "riders/r1/duty/sub/1.jpg",
      "riders/duty/1.jpg",
      "sellers/s1/duty/1.jpg",
      "xriders/r1/duty/1.jpg",
    ]) {
      expect(dutySelfieExpired(name, old, cutoff)).toBe(false);
    }
    expect(dutySelfieExpired("riders/r1/duty/1.jpg", undefined, cutoff)).toBe(false);
  });

  it("QA D-9: the resume offset sorts after every name in the finished folder and before the next folder", () => {
    expect(resumeOffset(null)).toBeUndefined();
    expect(resumeOffset("riders/r1")).toBeUndefined(); // not a folder cursor
    expect(resumeOffset("sellers/s1/")).toBeUndefined();
    const off = resumeOffset("riders/r1/")!;
    expect(off).toBe("riders/r10");
    for (const done of ["riders/r1/", "riders/r1/duty/9999999999999.jpg", "riders/r1/kyc/z.png", "riders/r1/\uffff"]) {
      expect(done < off).toBe(true);
    }
    for (const next of ["riders/r10/duty/1.jpg", "riders/r1a/duty/1.jpg", "riders/r2/duty/1.jpg"]) {
      expect(next >= off).toBe(true);
    }
  });
});
