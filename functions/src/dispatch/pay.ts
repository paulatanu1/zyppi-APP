import { FieldValue } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/https";
import { onSchedule } from "firebase-functions/scheduler";
import { logger } from "firebase-functions";
import { writeAudit } from "../shared/audit";
import { requireString } from "../shared/callable";
import { db } from "../shared/firebase";
import { requireRole } from "../shared/roles";
import { RIDERS } from "../riders/model";
import { EARNINGS, RIDER_DAYS, addRiderTotals, istDayAndWeek } from "./earnings";
import { requireRider } from "./rider_auth";

/**
 * Pocket: payouts (requested by the rider, paid by finance outside the app
 * via UPI / bank, recorded here), manual adjustments, and incentive
 * campaigns (riderOffers) settled every night.
 */

export const PAYOUTS = "payouts";
export const RIDER_OFFERS = "riderOffers";
export const MIN_PAYOUT_PAISE = 10000;

function int(v: unknown, what: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new HttpsError("invalid-argument", `Invalid ${what}`);
  }
  return v;
}

/** What can be paid out: unpaid earnings minus cash the rider still holds. */
export function payable(earningsBalancePaise: number, codBalancePaise: number): number {
  return Math.max(0, earningsBalancePaise - Math.max(0, codBalancePaise));
}

/** Request: {}. Asks finance to pay the whole payable balance. */
export const riderRequestPayout = onCall(async (request) => {
  const rider = await requireRider(request);
  const out = await openPayoutRequest(rider.ref, rider.ref.collection(PAYOUTS).doc(), "rider");
  if (out === "pending") throw new HttpsError("failed-precondition", "PAYOUT_PENDING");
  if (out === "too_small") throw new HttpsError("failed-precondition", "PAYOUT_TOO_SMALL");
  return out;
});

/**
 * Opens a payout request for the rider's whole payable balance at `doc`,
 * unless one is already open, `doc` exists, or it's under the minimum.
 */
async function openPayoutRequest(
  riderRef: FirebaseFirestore.DocumentReference,
  doc: FirebaseFirestore.DocumentReference,
  source: "rider" | "weekly",
  week?: string,
): Promise<{ id: string; amountPaise: number } | "pending" | "too_small" | "exists"> {
  return db.runTransaction(async (tx) => {
    const [r, open, existing] = await Promise.all([
      tx.get(riderRef),
      tx.get(riderRef.collection(PAYOUTS).where("status", "==", "requested").limit(1)),
      tx.get(doc),
    ]);
    if (existing.exists) return "exists";
    if (!open.empty) return "pending";
    const amount = payable((r.get("earningsBalancePaise") as number) ?? 0, (r.get("codBalancePaise") as number) ?? 0);
    if (amount < MIN_PAYOUT_PAISE) return "too_small";
    tx.create(doc, {
      status: "requested",
      amountPaise: amount,
      riderId: riderRef.id,
      riderName: r.get("fullName") ?? null,
      source,
      ...(week ? { week } : {}),
      requestedAt: FieldValue.serverTimestamp(),
    });
    return { id: doc.id, amountPaise: amount };
  });
}

/** The Monday (India time) of the week that ended before `now`'s week. */
export function settledWeek(now: Date): string {
  const { week } = istDayAndWeek(now);
  return new Date(Date.parse(`${week}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Monday 06:00 India time: weekly settlement. Every approved rider with at
 * least the minimum payable (earnings minus cash still held) gets a payout
 * request for finance (Rider payouts), one per rider per week
 * (`weekly_<monday>`), so a rerun never doubles it. Riders who already
 * asked are left as they are. Finance still pays and records it.
 */
export const weeklyRiderSettlement = onSchedule(
  { schedule: "0 6 * * 1", timeZone: "Asia/Kolkata", timeoutSeconds: 540 },
  async () => {
    const week = settledWeek(new Date());
    let opened = 0;
    let last: FirebaseFirestore.QueryDocumentSnapshot | undefined;
    for (;;) {
      let q = db
        .collection(RIDERS)
        .where("status", "==", "approved")
        .where("earningsBalancePaise", ">=", MIN_PAYOUT_PAISE)
        .orderBy("earningsBalancePaise")
        .limit(200);
      if (last) q = q.startAfter(last);
      const page = await q.get();
      for (const r of page.docs) {
        try {
          const out = await openPayoutRequest(r.ref, r.ref.collection(PAYOUTS).doc(`weekly_${week}`), "weekly", week);
          if (typeof out === "object") opened += 1;
        } catch (e) {
          logger.error("weekly settlement failed", { riderId: r.id, e });
        }
      }
      if (page.size < 200) break;
      last = page.docs[page.docs.length - 1];
    }
    logger.info("weekly rider settlement", { week, opened });
  },
);

/**
 * Request: {riderId, amountPaise, method: upi|bank|cash, reference, payoutId?}.
 * Finance records money sent; the rider's balance goes down by it.
 */
export const adminRecordPayout = onCall(async (request) => {
  const actor = requireRole(request, ["finance"]);
  const riderId = requireString(request.data?.riderId, "riderId");
  const amount = int(request.data?.amountPaise, "amount", 100, 10_000_000);
  const method = ["upi", "bank", "cash"].includes(request.data?.method) ? request.data.method : null;
  if (!method) throw new HttpsError("invalid-argument", "Invalid method");
  const reference = typeof request.data?.reference === "string" ? request.data.reference.trim().slice(0, 80) : "";
  if (method !== "cash" && reference.length < 4) throw new HttpsError("invalid-argument", "Add the UTR / reference");
  const riderRef = db.collection(RIDERS).doc(riderId);
  const payoutId = typeof request.data?.payoutId === "string" ? request.data.payoutId : null;
  const requestId = payoutRequestId(request.data?.requestId);
  if (!payoutId && !requestId) throw new HttpsError("invalid-argument", "Missing requestId");
  let duplicate = false;
  await db.runTransaction(async (tx) => {
    const doc = riderRef.collection(PAYOUTS).doc(payoutId ?? `manual_${requestId}`);
    const [rider, existing] = await Promise.all([tx.get(riderRef), tx.get(doc)]);
    if (!rider.exists) throw new HttpsError("not-found", "Rider not found");
    if (existing.get("status") === "paid" && (!requestId || existing.get("requestId") === requestId)) {
      // The same confirm sent twice (retry, double click): recorded already.
      duplicate = true;
      return;
    }
    if (payoutId && existing.get("status") !== "requested") throw new HttpsError("failed-precondition", "Already handled");
    if (!payoutId && existing.exists) throw new HttpsError("failed-precondition", "Already handled");
    const balance = (rider.get("earningsBalancePaise") as number) ?? 0;
    if (amount > balance) throw new HttpsError("failed-precondition", "More than the rider's unpaid earnings");
    tx.set(
      doc,
      {
        status: "paid",
        amountPaise: amount,
        method,
        reference: reference || null,
        riderId,
        riderName: rider.get("fullName") ?? null,
        paidBy: actor.uid,
        paidAt: FieldValue.serverTimestamp(),
        requestId: requestId ?? null,
      },
      { merge: true },
    );
    tx.update(riderRef, {
      earningsBalancePaise: FieldValue.increment(-amount),
      paidOutTotalPaise: FieldValue.increment(amount),
    });
    writeAudit(actor, { action: "rider.payout", target: doc.path, after: { amount, method, reference } }, tx);
  });
  return { ok: true, duplicate };
});

/** Client-made key for one "record payout" confirm (a UUID), or null. */
export function payoutRequestId(v: unknown): string | null {
  return typeof v === "string" && /^[\w-]{8,64}$/.test(v) ? v : null;
}

/**
 * True for a rider's own earnings row. `earnings` is also the name of the
 * sellers' ledger (marketplace/settlement.ts), whose rows have type "order"
 * too, so collection-group queries must drop those.
 */
export function isRiderLedgerPath(path: string): boolean {
  const parts = path.split("/");
  return parts.length === 4 && parts[0] === RIDERS && parts[2] === EARNINGS;
}

/** Request: {riderId, amountPaise (+/-), reason}. Manual credit or deduction. */
export const adminAdjustEarnings = onCall(async (request) => {
  const actor = requireRole(request, ["finance", "ops"]);
  const riderId = requireString(request.data?.riderId, "riderId");
  const amount = int(request.data?.amountPaise, "amount", -1_000_000, 1_000_000);
  if (amount === 0) throw new HttpsError("invalid-argument", "Amount can't be zero");
  const reason = typeof request.data?.reason === "string" ? request.data.reason.trim().slice(0, 200) : "";
  if (reason.length < 3) throw new HttpsError("invalid-argument", "Give a reason");
  const riderRef = db.collection(RIDERS).doc(riderId);
  const { day, week } = istDayAndWeek(new Date());
  await db.runTransaction(async (tx) => {
    if (!(await tx.get(riderRef)).exists) throw new HttpsError("not-found", "Rider not found");
    const row = riderRef.collection(EARNINGS).doc();
    tx.create(row, { type: "adjustment", amountPaise: amount, reason, by: actor.uid, day, week, at: FieldValue.serverTimestamp() });
    tx.update(riderRef, {
      earningsBalancePaise: FieldValue.increment(amount),
      earnedTotalPaise: FieldValue.increment(amount),
    });
    addRiderTotals(tx, riderRef, { day, week }, { earnedPaise: amount });
    writeAudit(actor, { action: "rider.adjust", target: row.path, after: { amount, reason } }, tx);
  });
  return { ok: true };
});

// ------------------------------------------------------------ incentives

export type OfferKind = "daily_target" | "weekly_target";

export interface RiderOffer {
  title: string;
  description: string;
  kind: OfferKind;
  /** Deliveries needed in the day / week. */
  target: number;
  rewardPaise: number;
  /** Empty = every area. */
  serviceAreaIds: string[];
  /** yyyy-mm-dd, India time, inclusive. */
  startDate: string;
  endDate: string;
  active: boolean;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function validateRiderOffer(raw: unknown): RiderOffer {
  const d = (raw ?? {}) as Record<string, unknown>;
  const title = typeof d.title === "string" ? d.title.trim() : "";
  if (title.length < 3 || title.length > 60) throw new HttpsError("invalid-argument", "Title: 3–60 characters");
  const kind = d.kind === "weekly_target" ? "weekly_target" : d.kind === "daily_target" ? "daily_target" : null;
  if (!kind) throw new HttpsError("invalid-argument", "Invalid kind");
  const startDate = String(d.startDate ?? "");
  const endDate = String(d.endDate ?? "");
  if (!DATE.test(startDate) || !DATE.test(endDate) || endDate < startDate) {
    throw new HttpsError("invalid-argument", "Pick a start and end date");
  }
  return {
    title,
    description: typeof d.description === "string" ? d.description.trim().slice(0, 200) : "",
    kind,
    target: int(d.target, "target", 1, 500),
    rewardPaise: int(d.rewardPaise, "reward", 100, 1_000_000),
    serviceAreaIds: Array.isArray(d.serviceAreaIds)
      ? d.serviceAreaIds.filter((x): x is string => typeof x === "string").slice(0, 20)
      : [],
    startDate,
    endDate,
    active: d.active !== false,
  };
}

/** Request: {id?, ...RiderOffer}. */
export const adminSaveRiderOffer = onCall(async (request) => {
  const actor = requireRole(request, ["ops"]);
  const offer = validateRiderOffer(request.data);
  const id = typeof request.data?.id === "string" && /^[\w-]{1,64}$/.test(request.data.id) ? request.data.id : null;
  const ref = id ? db.collection(RIDER_OFFERS).doc(id) : db.collection(RIDER_OFFERS).doc();
  await ref.set({ ...offer, updatedAt: FieldValue.serverTimestamp(), updatedBy: actor.uid }, { merge: true });
  await writeAudit(actor, { action: "riderOffer.save", target: ref.path, after: offer });
  return { id: ref.id };
});

/** The day (daily) or week-start (weekly) periods of `offer` that ended by `today`. */
export function endedPeriod(offer: Pick<RiderOffer, "kind" | "startDate" | "endDate">, today: string, weekOfToday: string): string | null {
  // Settle yesterday's day / last week, if it was inside the offer.
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  if (offer.kind === "daily_target") {
    return yesterday >= offer.startDate && yesterday <= offer.endDate ? yesterday : null;
  }
  if (today !== weekOfToday) return null; // weeks settle on Monday
  const lastWeek = new Date(Date.parse(`${weekOfToday}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
  const lastSunday = new Date(Date.parse(`${weekOfToday}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return lastSunday >= offer.startDate && lastWeek <= offer.endDate ? lastWeek : null;
}

/** The days a settled period covers: the day itself, or Monday–Sunday. */
export function periodDays(kind: OfferKind, period: string): string[] {
  if (kind === "daily_target") return [period];
  const start = Date.parse(`${period}T00:00:00Z`);
  return Array.from({ length: 7 }, (_, i) => new Date(start + i * 86_400_000).toISOString().slice(0, 10));
}

/** riders/{uid}/days/{day} (other `days` collections are stats). */
export function isRiderDayPath(path: string): boolean {
  const parts = path.split("/");
  return parts.length === 4 && parts[0] === RIDERS && parts[2] === RIDER_DAYS;
}

/**
 * 00:15 India time: pays every rider who hit an incentive target in the
 * period that just ended. Idempotent (one ledger row per offer, period
 * and rider).
 */
export const settleIncentives = onSchedule(
  { schedule: "15 0 * * *", timeZone: "Asia/Kolkata", timeoutSeconds: 300 },
  async () => {
    await settleIncentivesOn(new Date());
  },
);

/**
 * Transition fallback (QA D-4). riders/{uid}/days.deliveries only counts
 * deliveries from the B7 functions deploy on (plus what
 * backfill-b7-rider-totals.ts rebuilt), so for a week after the deploy
 * settleIncentivesOn also counts the period's order rows in the earnings
 * ledger, the old way, and takes the larger count per rider. Up to and
 * including this India day the fallback runs; after it, only day totals.
 *
 * Set it to the functions deploy day + 7 (IST) before deploying
 * (scripts/README.md, gate 5). The value here is a safe placeholder:
 * a later date only costs the old ledger reads for longer. REMOVE the
 * fallback (this constant, ledgerOrderCounts and its call) in the first
 * functions release after this date.
 */
export const INCENTIVE_LEDGER_FALLBACK_UNTIL = "2026-12-22";

/** Order rows per rider in a period's ledger (the pre-B7 count; QA D-4 fallback only). */
async function ledgerOrderCounts(kind: OfferKind, period: string): Promise<Map<string, number>> {
  const field = kind === "daily_target" ? "day" : "week";
  const rows = await db.collectionGroup(EARNINGS).where("type", "==", "order").where(field, "==", period).get();
  const counts = new Map<string, number>();
  for (const r of rows.docs) {
    if (!isRiderLedgerPath(r.ref.path)) continue; // a seller's ledger row
    const riderId = r.ref.parent.parent!.id;
    counts.set(riderId, (counts.get(riderId) ?? 0) + 1);
  }
  return counts;
}

/** settleIncentives' work for the periods that ended by `now` (tests call it). */
export async function settleIncentivesOn(
  now: Date,
  opts: { ledgerFallbackUntil?: string } = {},
): Promise<void> {
  const { day: today, week } = istDayAndWeek(now);
  const fallback = today <= (opts.ledgerFallbackUntil ?? INCENTIVE_LEDGER_FALLBACK_UNTIL);
  const offers = await db.collection(RIDER_OFFERS).where("active", "==", true).get();
  for (const o of offers.docs) {
    const offer = o.data() as RiderOffer;
    const period = endedPeriod(offer, today, week);
    if (!period) continue;
    // Deliveries per rider from riders/{uid}/days (addRiderTotals), not
    // a scan of every ledger row of the period (B7-9, audit F10).
    const rows = await db.collectionGroup(RIDER_DAYS).where("day", "in", periodDays(offer.kind, period)).get();
    const counts = new Map<string, number>();
    for (const r of rows.docs) {
      if (!isRiderDayPath(r.ref.path)) continue; // stats/daily/days, stats/areas/days
      const n = r.get("deliveries");
      if (typeof n !== "number" || n <= 0) continue;
      const riderId = r.ref.parent.parent!.id;
      counts.set(riderId, (counts.get(riderId) ?? 0) + n);
    }
    if (fallback) {
      for (const [riderId, n] of await ledgerOrderCounts(offer.kind, period)) {
        counts.set(riderId, Math.max(counts.get(riderId) ?? 0, n));
      }
    }
    for (const [riderId, n] of counts) {
      if (n < offer.target) continue;
      const riderRef = db.collection(RIDERS).doc(riderId);
      const rider = await riderRef.get();
      if (offer.serviceAreaIds.length && !offer.serviceAreaIds.includes(rider.get("serviceAreaId"))) continue;
      const row = riderRef.collection(EARNINGS).doc(`incentive_${o.id}_${period}`);
      try {
        await db.runTransaction(async (tx) => {
          if ((await tx.get(row)).exists) return;
          const { day: d, week: w } = istDayAndWeek(new Date());
          tx.create(row, {
            type: "incentive",
            offerId: o.id,
            title: offer.title,
            period,
            amountPaise: offer.rewardPaise,
            day: d,
            week: w,
            at: FieldValue.serverTimestamp(),
          });
          tx.update(riderRef, {
            earningsBalancePaise: FieldValue.increment(offer.rewardPaise),
            earnedTotalPaise: FieldValue.increment(offer.rewardPaise),
          });
          addRiderTotals(tx, riderRef, { day: d, week: w }, { earnedPaise: offer.rewardPaise });
        });
      } catch (e) {
        logger.error("incentive credit failed", { offer: o.id, riderId, e });
      }
    }
  }
}
