import { Timestamp } from "firebase-admin/firestore";
import type { DocumentSnapshot } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { candidateFrom, silentAlertDue } from "../../src/dispatch/dispatch";
import { doorWaitLeftMs, freshPosition, judgeArrival, parseStaleStep } from "../../src/dispatch/delivery";
import { DROP_GEOFENCE_M } from "../../src/dispatch/pickups";
import { freshPosition as returnPosition } from "../../src/returns/rider";
import { istDayAndWeek } from "../../src/dispatch/earnings";
import {
  type Candidate,
  DEFAULT_RIDER_CONFIG,
  distanceM,
  earningFor,
  etaMinutes,
  impossibleJump,
  istHhmm,
  judgePing,
  PENDING_FIX_AGREE_M,
  STALE_POSITION_MS,
  newHandoverCode,
  parseRiderConfig,
  pickRider,
  requirePoint,
  withinCashLimit,
} from "../../src/dispatch/model";

const store = { lat: 23.3324, lng: 86.3617 }; // Purulia
// ~0.0045° latitude ≈ 500 m.
const at = (dLat: number) => ({ lat: store.lat + dLat, lng: store.lng });
const now = Date.UTC(2026, 10, 16, 6, 0);

const rider = (uid: string, dLat: number, over: Partial<Candidate> = {}): Candidate => ({
  uid,
  ...at(dLat),
  pingAtMs: now - 30_000,
  activeOrderId: null,
  offerOrderId: null,
  onBreakUntilMs: null,
  idleSinceMs: now - 60_000,
  inSlot: false,
  codBalancePaise: 0,
  ...over,
});

const cfg = DEFAULT_RIDER_CONFIG.dispatch;

describe("geo", () => {
  it("measures straight-line distance and road ETA", () => {
    expect(distanceM(store, at(0.009))).toBeGreaterThan(950);
    expect(distanceM(store, at(0.009))).toBeLessThan(1050);
    expect(etaMinutes(0)).toBe(1);
    expect(etaMinutes(1000)).toBe(5); // 1.3 km at 18 km/h
  });

  it("flags impossible GPS jumps", () => {
    expect(impossibleJump(store, at(0.009), 60)).toBe(false); // 1 km/min
    expect(impossibleJump(store, at(0.09), 30)).toBe(true); // 10 km in 30 s
    expect(impossibleJump(null, store, 5)).toBe(false);
  });

  it("validates positions from the app", () => {
    expect(requirePoint({ lat: 23.3, lng: 86.3, accuracy: 12.4 })).toEqual({ lat: 23.3, lng: 86.3, accuracy: 12 });
    expect(() => requirePoint({ lat: 0, lng: 0 })).toThrow(/LOCATION_REQUIRED/);
    expect(() => requirePoint({ lat: "x" })).toThrow();
  });
});

describe("pickRider", () => {
  it("picks the nearest free rider with a fresh position", () => {
    const pick = pickRider([rider("far", 0.018), rider("near", 0.002)], store, cfg, [], now);
    expect(pick?.uid).toBe("near");
  });

  it("skips busy, offered, on-break, stale, tried and out-of-range riders", () => {
    const riders = [
      rider("busy", 0.001, { activeOrderId: "o1" }),
      rider("offered", 0.001, { offerOrderId: "o2" }),
      rider("break", 0.001, { onBreakUntilMs: now + 60_000 }),
      rider("stale", 0.001, { pingAtMs: now - 10 * 60_000 }),
      rider("tried", 0.001),
      rider("far", 0.1), // ~11 km
      rider("ok", 0.03),
    ];
    expect(pickRider(riders, store, cfg, ["tried"], now)?.uid).toBe("ok");
    expect(pickRider(riders.slice(0, 6), store, cfg, ["tried"], now)).toBeNull();
  });

  it("within 500 m prefers booked-slot riders, then the longest idle", () => {
    const a = rider("idle-short", 0.001, { idleSinceMs: now - 60_000 });
    const b = rider("idle-long", 0.002, { idleSinceMs: now - 30 * 60_000 });
    expect(pickRider([a, b], store, cfg, [], now)?.uid).toBe("idle-long");
    const c = rider("slot", 0.003, { inSlot: true });
    expect(pickRider([a, b, c], store, cfg, [], now)?.uid).toBe("slot");
    // A slot rider 2 km away loses to a free one next door.
    const d = rider("slot-far", 0.018, { inSlot: true });
    expect(pickRider([a, d], store, cfg, [], now)?.uid).toBe("idle-short");
  });
});

describe("cash limit", () => {
  const limit = { collectPaise: 50_000, cashLimitPaise: 300_000 };

  it("skips riders the order's cash would take past the limit", () => {
    const full = rider("full", 0.001, { codBalancePaise: 260_000 });
    const ok = rider("ok", 0.01, { codBalancePaise: 250_000 });
    expect(pickRider([full, ok], store, cfg, [], now, limit)?.uid).toBe("ok");
    expect(pickRider([full], store, cfg, [], now, limit)).toBeNull();
  });

  it("ignores the limit for prepaid orders and when it is 0", () => {
    const full = rider("full", 0.001, { codBalancePaise: 900_000 });
    expect(pickRider([full], store, cfg, [], now, { collectPaise: 0, cashLimitPaise: 300_000 })?.uid).toBe("full");
    expect(pickRider([full], store, cfg, [], now, { collectPaise: 50_000, cashLimitPaise: 0 })?.uid).toBe("full");
    expect(pickRider([full], store, cfg, [], now)?.uid).toBe("full");
  });

  it("allows landing exactly on the limit", () => {
    expect(withinCashLimit(250_000, limit)).toBe(true);
    expect(withinCashLimit(250_001, limit)).toBe(false);
    expect(withinCashLimit(-5, limit)).toBe(true);
  });
});

describe("parseRiderConfig", () => {
  it("defaults everything", () => {
    expect(parseRiderConfig(undefined)).toEqual(DEFAULT_RIDER_CONFIG);
  });

  it("clamps and cleans admin values", () => {
    const c = parseRiderConfig({
      dispatch: { auto: false, assignAt: "packed", offerSeconds: 5, maxOffers: 99, maxDistanceKm: 3 },
      emergency: { accident: " 1033 ", ambulance: "" },
      pay: { default: { basePaise: 3000, perKmPaise: 800, minPaise: 3000, maxPaise: 100 }, a1: { basePaise: 2000 } },
      peak: [{ start: "18:00", end: "21:00", extraPaise: 500 }, { start: "bad", end: "x" }],
      surge: { enabled: true, extraPaise: 1500 },
    });
    expect(c.dispatch).toMatchObject({ auto: false, assignAt: "packed", offerSeconds: 15, maxOffers: 10, maxDistanceKm: 3 });
    expect(c.emergency).toEqual({ ambulance: "108", police: "112", accident: "1033" });
    expect(c.pay.default.maxPaise).toBe(3000); // never below min
    expect(c.pay.a1.basePaise).toBe(2000);
    expect(c.peak).toHaveLength(1);
    expect(c.surge).toMatchObject({ enabled: true, extraPaise: 1500 });
  });
});

describe("earningFor", () => {
  const config = parseRiderConfig({
    pay: { default: { basePaise: 2500, perKmPaise: 600, minPaise: 3000, maxPaise: 8000 } },
    peak: [{ start: "18:00", end: "21:00", extraPaise: 500 }],
  });
  // 06:00 UTC = 11:30 IST; 13:30 UTC = 19:00 IST.
  const morning = new Date(Date.UTC(2026, 10, 16, 6, 0));
  const evening = new Date(Date.UTC(2026, 10, 16, 13, 30));

  it("pays base + per road km, clamped to min / max", () => {
    expect(earningFor(config, "a1", 0, morning).totalPaise).toBe(3000); // min
    const e = earningFor(config, "a1", 2000, morning); // 2.6 km by road
    expect(e.distanceM).toBe(2600);
    expect(e.totalPaise).toBe(2500 + 1560);
    expect(e.basePaise + e.distancePaise).toBe(e.totalPaise);
    expect(earningFor(config, "a1", 20000, morning).totalPaise).toBe(8000); // max
  });

  it("adds peak-hour and surge extras", () => {
    expect(earningFor(config, "a1", 2000, evening).peakPaise).toBe(500);
    const surge = parseRiderConfig({ surge: { enabled: true, extraPaise: 1000 } });
    expect(earningFor(surge, "a1", 0, morning).surgePaise).toBe(1000);
  });

  it("uses India time", () => {
    expect(istHhmm(evening)).toBe("19:00");
    expect(istDayAndWeek(new Date(Date.UTC(2026, 10, 15, 20, 0)))).toEqual({ day: "2026-11-16", week: "2026-11-16" });
    expect(istDayAndWeek(new Date(Date.UTC(2026, 10, 15, 6, 0)))).toEqual({ day: "2026-11-15", week: "2026-11-09" });
  });
});

it("handover codes are 4 digits", () => {
  for (let i = 0; i < 50; i++) expect(newHandoverCode()).toMatch(/^\d{4}$/);
});

describe("pay and gigs", async () => {
  const { payable, validateRiderOffer, endedPeriod, isRiderLedgerPath, payoutRequestId } = await import(
    "../../src/dispatch/pay"
  );
  const { bookingProblem, slotKey, templatesFor } = await import("../../src/dispatch/gigs");

  it("counts only riders' ledger rows for incentives (not sellers')", () => {
    expect(isRiderLedgerPath("riders/r1/earnings/o1_order")).toBe(true);
    expect(isRiderLedgerPath("sellers/s1/earnings/o1_order")).toBe(false);
    expect(isRiderLedgerPath("riders/r1/payouts/p1")).toBe(false);
  });

  it("accepts only well-formed payout request ids", () => {
    expect(payoutRequestId("0b6f1d4e-7a8c-4c3b-9d2e-1f0a5b6c7d8e")).toBe("0b6f1d4e-7a8c-4c3b-9d2e-1f0a5b6c7d8e");
    expect(payoutRequestId("short")).toBeNull();
    expect(payoutRequestId("a/b/c/d/e/f/g")).toBeNull();
    expect(payoutRequestId(42)).toBeNull();
  });

  it("pays out earnings minus cash still held", () => {
    expect(payable(50000, 12000)).toBe(38000);
    expect(payable(5000, 12000)).toBe(0);
    expect(payable(5000, -100)).toBe(5000);
  });

  it("validates incentive campaigns", () => {
    const o = validateRiderOffer({
      title: "15 orders today",
      kind: "daily_target",
      target: 15,
      rewardPaise: 15000,
      startDate: "2026-11-16",
      endDate: "2026-11-30",
    });
    expect(o).toMatchObject({ kind: "daily_target", target: 15, active: true, serviceAreaIds: [] });
    expect(() => validateRiderOffer({ ...o, endDate: "2026-11-01" })).toThrow(/date/);
  });

  it("settles yesterday for daily offers and last week on Mondays", () => {
    const daily = { kind: "daily_target" as const, startDate: "2026-11-10", endDate: "2026-11-20" };
    expect(endedPeriod(daily, "2026-11-16", "2026-11-16")).toBe("2026-11-15");
    expect(endedPeriod(daily, "2026-11-10", "2026-11-09")).toBeNull(); // started today
    const weekly = { kind: "weekly_target" as const, startDate: "2026-11-01", endDate: "2026-11-30" };
    expect(endedPeriod(weekly, "2026-11-16", "2026-11-16")).toBe("2026-11-09");
    expect(endedPeriod(weekly, "2026-11-17", "2026-11-16")).toBeNull(); // not Monday
  });

  it("books slots only ahead of time and within the window", () => {
    const t = { start: "19:00", end: "23:00", capacity: 5, bonusPaise: 0 };
    const now = Date.UTC(2026, 10, 16, 6, 0); // 11:30 IST
    expect(bookingProblem("2026-11-16", t, now, 7)).toBeNull();
    expect(bookingProblem("2026-11-16", { ...t, start: "07:00" }, now, 7)).toBe("SLOT_STARTED");
    expect(bookingProblem("2026-11-30", t, now, 7)).toBe("TOO_FAR_AHEAD");
    expect(slotKey("2026-11-16", "19:00")).toBe("2026-11-16_1900");
  });

  it("uses an area's own slot templates, else the defaults", () => {
    const c = parseRiderConfig({ slotTemplates: { a1: [{ start: "08:00", end: "12:00", capacity: 3 }] } });
    expect(templatesFor(c, "a1")).toEqual([{ start: "08:00", end: "12:00", capacity: 3, bonusPaise: 0 }]);
    expect(templatesFor(c, "a2")).toHaveLength(4);
  });
});

describe("silentAlertDue (audit S8)", () => {
  it("alerts once per silence", () => {
    expect(silentAlertDue(0, 1000)).toBe(true); // never alerted
    expect(silentAlertDue(5000, 1000)).toBe(false); // already alerted this silence
    expect(silentAlertDue(5000, 9000)).toBe(true); // pinged since, silent again
  });
});

describe("riderPing position (audit D-4)", () => {
  type Pos = { lat: number; lng: number };
  interface State {
    pos: Pos | null;
    posAtMs: number | null;
    pending: Pos | null;
  }
  /** What riderPing writes for each verdict (presence.ts). */
  const step = (s: State, next: Pos, nowMs: number, mocked = false): State => {
    const v = judgePing({ prev: s.pos, posAtMs: s.posAtMs, pending: s.pending, next, mocked, nowMs });
    if (v === "accept") return { pos: next, posAtMs: nowMs, pending: null };
    if (v === "pending") return { ...s, pending: next };
    return s;
  };
  const start: State = { pos: null, posAtMs: null, pending: null };
  const km2 = at(0.018); // ~2 km north

  it("recovers from one bad fix: 0 km, 2 km at 60 s, then 0 km at 20 s", () => {
    let s = step(start, store, now);
    s = step(s, km2, now + 60_000); // 33 m/s: plausible, accepted
    expect(s.pos).toEqual(km2);
    s = step(s, store, now + 80_000); // 100 m/s from 2 km: held as pending
    expect(s.pos).toEqual(km2);
    expect(s.pending).toEqual(store);
    s = step(s, store, now + 100_000); // agrees with pending: accepted
    expect(s.pos).toEqual(store);
    expect(s.posAtMs).toBe(now + 100_000);
    expect(s.pending).toBeNull();
  });

  it("accepts two pings that agree 2 km away, not one", () => {
    let s = step(start, store, now);
    s = step(s, km2, now + 20_000);
    expect(s.pos).toEqual(store);
    s = step(s, at(0.018 + 0.002), now + 40_000); // ~220 m from the pending fix
    expect(s.pos).toEqual(at(0.02));
  });

  it("drops a pending fix the next ping doesn't agree with", () => {
    let s = step(start, store, now);
    s = step(s, km2, now + 20_000);
    s = step(s, at(-0.018), now + 40_000); // 2 km the other way: new pending
    expect(s.pos).toEqual(store);
    expect(s.pending).toEqual(at(-0.018));
    s = step(s, at(0.0005), now + 60_000); // ~55 m from the accepted point
    expect(s.pos).toEqual(at(0.0005));
    expect(s.pending).toBeNull();
  });

  it("only agrees within PENDING_FIX_AGREE_M", () => {
    const pending = km2;
    const base = { prev: store, posAtMs: now - 20_000, pending, mocked: false, nowMs: now };
    expect(distanceM(pending, at(0.018 + 0.0025))).toBeLessThanOrEqual(PENDING_FIX_AGREE_M);
    expect(judgePing({ ...base, next: at(0.018 + 0.0025) })).toBe("accept");
    expect(distanceM(pending, at(0.018 + 0.004))).toBeGreaterThan(PENDING_FIX_AGREE_M);
    expect(judgePing({ ...base, next: at(0.018 + 0.004) })).toBe("pending");
  });

  it("never accepts a mocked ping", () => {
    expect(judgePing({ prev: null, posAtMs: null, pending: null, next: store, mocked: true, nowMs: now })).toBe("reject");
    expect(
      judgePing({ prev: store, posAtMs: now - STALE_POSITION_MS - 1, pending: null, next: store, mocked: true, nowMs: now }),
    ).toBe("reject");
    expect(judgePing({ prev: store, posAtMs: now - 20_000, pending: km2, next: km2, mocked: true, nowMs: now })).toBe(
      "reject",
    );
    let s = step(start, store, now);
    s = step(s, km2, now + 20_000, true);
    s = step(s, km2, now + 40_000, true);
    expect(s).toEqual({ pos: store, posAtMs: now, pending: null });
  });

  it("frees a rider already stuck: a stale position takes the next real fix", () => {
    const far = at(0.45); // ~50 km
    const stuck = { prev: store, pending: null, next: far, mocked: false, nowMs: now };
    expect(judgePing({ ...stuck, posAtMs: now - STALE_POSITION_MS - 1 })).toBe("accept");
    expect(judgePing({ ...stuck, posAtMs: now - 60_000 })).toBe("pending");
  });

  /** A rider doc as riderPing leaves it. */
  const riderDoc = (presence: Record<string, unknown>) =>
    ({ get: (k: string) => (k === "presence" ? presence : undefined) }) as unknown as DocumentSnapshot;

  it("freshPosition ignores a refreshed heartbeat while posAt is stale", () => {
    const presence = {
      ...store,
      at: Timestamp.fromMillis(now - 10_000), // a refused fix just refreshed it
      posAt: Timestamp.fromMillis(now - 5 * 60_000),
    };
    expect(freshPosition(riderDoc(presence), 3 * 60_000, now)).toBeNull();
    expect(freshPosition(riderDoc({ ...presence, posAt: Timestamp.fromMillis(now - 60_000) }), 3 * 60_000, now)).toEqual(
      store,
    );
    // Riders whose doc predates posAt: the heartbeat, as before.
    expect(freshPosition(riderDoc({ ...store, at: Timestamp.fromMillis(now - 60_000) }), 3 * 60_000, now)).toEqual(store);
  });

  it("return pickups judge freshness by posAt too", () => {
    const stale = { ...store, at: Timestamp.fromMillis(now - 10_000), posAt: Timestamp.fromMillis(now - 5 * 60_000) };
    expect(returnPosition(riderDoc(stale), now)).toBeNull();
    expect(returnPosition(riderDoc({ ...stale, posAt: Timestamp.fromMillis(now - 60_000) }), now)).toEqual(store);
    expect(returnPosition(riderDoc({ ...store, at: Timestamp.fromMillis(now - 60_000) }), now)).toEqual(store);
  });

  it("dispatch judges freshness by posAt too", () => {
    const presence = { ...store, at: Timestamp.fromMillis(now - 5_000), posAt: Timestamp.fromMillis(now - 600_000) };
    expect(candidateFrom("r1", { presence }).pingAtMs).toBe(now - 600_000);
    expect(candidateFrom("r1", { presence: { ...store, at: Timestamp.fromMillis(now - 5_000) } }).pingAtMs).toBe(
      now - 5_000,
    );
  });
});

describe("riderArrived drop geofence (audit D-3)", () => {
  const drop = store;
  const first = { atCustomer: false, hasArrivedAt: false };

  it("starts the door wait near the drop", () => {
    expect(judgeArrival({ ...first, here: at(0.002), drop })).toEqual({ startWait: true, far: null });
    expect(distanceM(at(0.0026), drop)).toBeLessThanOrEqual(DROP_GEOFENCE_M);
  });

  it("doesn't start it far away, and records how far", () => {
    const here = at(0.009); // ~1 km
    expect(judgeArrival({ ...first, here, drop })).toEqual({
      startWait: false,
      far: { distanceM: distanceM(here, drop) },
    });
  });

  it("doesn't start it without a fresh position", () => {
    expect(judgeArrival({ ...first, here: null, drop })).toEqual({ startWait: false, far: { distanceM: null } });
  });

  it("an address without a pin counts, flagged for ops", () => {
    expect(judgeArrival({ ...first, here: null, drop: null })).toEqual({
      startWait: true,
      far: { distanceM: null, noCoords: true },
    });
  });

  it("arrived far, then near: the near call starts the wait, once", () => {
    const far = judgeArrival({ ...first, here: at(0.009), drop });
    expect(far.startWait).toBe(false);
    // riderStage is now at_customer, riderArrivedAt still unset.
    expect(judgeArrival({ atCustomer: true, hasArrivedAt: false, here: at(0.001), drop }).startWait).toBe(true);
    expect(judgeArrival({ atCustomer: true, hasArrivedAt: true, here: at(0.001), drop }).startWait).toBe(false);
  });

  it("without riderArrivedAt the full door wait remains (doorWaitLeftMs unchanged)", () => {
    expect(doorWaitLeftMs(undefined, 10, now)).toBe(10 * 60_000);
    expect(doorWaitLeftMs(Timestamp.fromMillis(now - 4 * 60_000), 10, now)).toBe(6 * 60_000);
  });
});

describe("parseStaleStep (audit D-9)", () => {
  const now = 1_800_000_000_000;
  it("takes the app's queued kinds and a recent queuedAt", () => {
    expect(parseStaleStep({ kind: "arrived", queuedAt: now - 3 * 3600_000 }, now)).toEqual({
      kind: "arrived",
      queuedAtMs: now - 3 * 3600_000,
    });
    expect(parseStaleStep({ kind: "deliver", queuedAt: now }, now).kind).toBe("deliver");
  });
  it("refuses other kinds and bad times", () => {
    for (const kind of ["delivered", "pickUp", "", 3, undefined]) {
      expect(() => parseStaleStep({ kind, queuedAt: now }, now)).toThrow("Invalid kind");
    }
    for (const queuedAt of ["1", NaN, Infinity, now + 10 * 60_000, now - 8 * 86_400_000, undefined]) {
      expect(() => parseStaleStep({ kind: "arrived", queuedAt }, now)).toThrow("Invalid queuedAt");
    }
  });
});
