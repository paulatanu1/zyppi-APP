import { type DocumentSnapshot, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { HttpsError } from "firebase-functions/https";
import { istDayAndWeek } from "./earnings";

/**
 * Go-online selfie (rider app `lib/features/selfie`). The phone checks
 * liveness and matches the live selfie to the application selfie
 * (MobileFaceNet, cosine); this re-checks what it can and keeps every selfie
 * in `riders/{uid}/selfies` so ops can audit.
 */

/** Keep in step with `selfieMatchThreshold` in the rider app (face_math.dart). */
export const SELFIE_MIN_SCORE = 0.65;
/** The selfie must have been uploaded this recently. */
export const SELFIE_MAX_AGE_MS = 5 * 60_000;
/** Failed checks in a day (IST) before going online is locked. */
export const SELFIE_FAILS_PER_DAY = 5;
/**
 * Liveness-only passes (no KYC selfie to match) per IST week before ops
 * must clear the rider (adminClearSelfieReview; audit D-1).
 */
export const NO_REFERENCE_PASSES_PER_WEEK = 2;
/** How long an ops clearance lets liveness-only selfies through. */
export const SELFIE_REVIEW_CLEAR_MS = 7 * 86_400_000;

export const SELFIES = "selfies";

export interface SelfieInput {
  path: string;
  score: number | null;
  noReference: boolean;
}

export type SelfieVerdict = "ok" | "SELFIE_REQUIRED" | "SELFIE_MISMATCH" | "SELFIE_LOCKED" | "SELFIE_REVIEW_NEEDED";

/** Float slack at the ends of [-1, 1] (a cosine of unit vectors can round past 1). */
export const SCORE_EPSILON = 1e-6;
/** A cosine score from the app: finite and in [-1, 1] (± SCORE_EPSILON). */
const validScore = (v: number) => Number.isFinite(v) && v >= -1 - SCORE_EPSILON && v <= 1 + SCORE_EPSILON;

/** The request's `selfie`, or null when it's missing / not the rider's own. */
export function readSelfie(uid: string, raw: unknown): SelfieInput | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  const path = typeof s.path === "string" ? s.path : "";
  // riders/{uid}/duty/{file}: one level, no "..".
  if (!new RegExp(`^riders/${uid}/duty/[A-Za-z0-9_-]+\\.jpg$`).test(path)) return null;
  // A score that is sent must be a real cosine score, even with noReference.
  if (s.score != null && !(typeof s.score === "number" && validScore(s.score))) return null;
  const score = typeof s.score === "number" ? s.score : null;
  const noReference = s.noReference === true;
  if (score === null && !noReference) return null;
  return { path, score, noReference };
}

/**
 * `noRefPassesThisWeek`: liveness-only passes already this IST week;
 * `reviewCleared`: ops cleared the rider (selfieReview.clearedUntil > now).
 */
export function judgeSelfie(
  s: SelfieInput | null,
  o: {
    uploadedMs: number | null;
    nowMs: number;
    failsToday: number;
    noRefPassesThisWeek?: number;
    reviewCleared?: boolean;
  },
): SelfieVerdict {
  if (o.failsToday >= SELFIE_FAILS_PER_DAY) return "SELFIE_LOCKED";
  if (!s || o.uploadedMs === null) return "SELFIE_REQUIRED";
  const age = o.nowMs - o.uploadedMs;
  if (age > SELFIE_MAX_AGE_MS || age < -60_000) return "SELFIE_REQUIRED";
  if (s.score !== null && !validScore(s.score)) return "SELFIE_REQUIRED";
  if (s.noReference) {
    const capped = (o.noRefPassesThisWeek ?? 0) >= NO_REFERENCE_PASSES_PER_WEEK;
    return capped && !o.reviewCleared ? "SELFIE_REVIEW_NEEDED" : "ok";
  }
  return (s.score ?? 0) >= SELFIE_MIN_SCORE ? "ok" : "SELFIE_MISMATCH";
}

async function uploadedMs(path: string): Promise<number | null> {
  try {
    const [meta] = await getStorage().bucket().file(path).getMetadata();
    const t = Date.parse(String(meta.timeCreated ?? ""));
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/** Liveness-only passes this IST week, from riders/{uid}.selfieNoRefWeek {week, count}. */
export function noRefPassesIn(raw: unknown, week: string): number {
  const w = (raw ?? {}) as { week?: unknown; count?: unknown };
  return w.week === week && typeof w.count === "number" ? w.count : 0;
}

/** True while ops' clearance (riders/{uid}.selfieReview.clearedUntil) lasts. */
export function reviewClearedAt(raw: unknown, nowMs: number): boolean {
  const until = (raw as { clearedUntil?: { toMillis?: () => number } } | null | undefined)?.clearedUntil;
  return typeof until?.toMillis === "function" && until.toMillis() > nowMs;
}

/**
 * The rider-doc fields that count one more liveness-only pass this week:
 * an atomic increment within the stored week, a fresh {week, count: 1}
 * once the week has moved on.
 */
export function noRefPassUpdate(stored: unknown, week: string): Record<string, unknown> {
  return (stored as { week?: unknown } | null | undefined)?.week === week
    ? { "selfieNoRefWeek.count": FieldValue.increment(1) }
    : { selfieNoRefWeek: { week, count: 1 } };
}

/**
 * Throws SELFIE_REQUIRED / SELFIE_MISMATCH / SELFIE_LOCKED /
 * SELFIE_REVIEW_NEEDED unless the request carries a fresh, matching duty
 * selfie. Records every attempt that names a selfie.
 * Returns rider-doc fields the caller writes with its go-online update, so
 * a liveness-only pass counts only once the rider is really online.
 */
export async function requireDutySelfie(
  rider: DocumentSnapshot,
  raw: unknown,
  nowMs = Date.now(),
): Promise<Record<string, unknown>> {
  const selfie = readSelfie(rider.id, raw);
  const { day, week } = istDayAndWeek(new Date(nowMs));
  const dayRef = rider.ref.collection("days").doc(day);
  const failsToday = Number((await dayRef.get()).get("selfieFails") ?? 0);
  const uploaded = selfie ? await uploadedMs(selfie.path) : null;
  const noRefPassesThisWeek = noRefPassesIn(rider.get("selfieNoRefWeek"), week);
  const verdict = judgeSelfie(selfie, {
    uploadedMs: uploaded,
    nowMs,
    failsToday,
    noRefPassesThisWeek,
    reviewCleared: reviewClearedAt(rider.get("selfieReview"), nowMs),
  });
  if (selfie) {
    const hasKyc = typeof rider.get("docs.selfie") === "string";
    await rider.ref.collection(SELFIES).add({
      path: selfie.path,
      score: selfie.score,
      noReference: selfie.noReference,
      passed: verdict === "ok",
      verdict,
      // Liveness only, or the app said there was nothing to match: ops look.
      review: selfie.noReference,
      hasKycSelfie: hasKyc,
      day,
      at: FieldValue.serverTimestamp(),
    });
  }
  if (verdict === "SELFIE_MISMATCH") {
    await dayRef.set({ day, selfieFails: FieldValue.increment(1) }, { merge: true });
  }
  if (verdict !== "ok") throw new HttpsError("failed-precondition", verdict);
  return selfie?.noReference ? noRefPassUpdate(rider.get("selfieNoRefWeek"), week) : {};
}
