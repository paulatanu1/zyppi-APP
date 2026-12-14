import { FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { logger } from "firebase-functions";
import { onSchedule } from "firebase-functions/scheduler";
import { db } from "../shared/firebase";

/**
 * Duty-selfie retention (Batch 7, decision D5, amended 2026-12-14): go-online
 * selfies (riders/{uid}/duty/{millis}.jpg) are deleted 90 days after upload.
 * A GCS lifecycle rule can't do it: KYC evidence (riders/{uid}/kyc/…) shares
 * the `riders/` prefix and the `.jpg` suffix. So this lists the rider
 * folders, then only each `duty/` folder, and deletes only paths that match
 * DUTY_PATH exactly. Paged, within a time budget; a run that stops early
 * (budget or error) saves its cursor (cleanupState/dutySelfies) and the
 * next night's listing starts after it. A failed delete is counted and
 * retried on the next full pass.
 * The riders/{uid}/selfies rows keep their `path` (the admin audit shows a
 * missing image for a file past 90 days).
 */

export const DUTY_SELFIE_RETENTION_MS = 90 * 86_400_000;
/** riders/{uid}/duty/{file}: one level, nothing else. */
export const DUTY_PATH = /^riders\/[^/]+\/duty\/[^/]+$/;
const STATE_DOC = "cleanupState/dutySelfies";
const PAGE = 500;

/** Whether `name` is a duty selfie created before `cutoffMs` (pure; the only delete test). */
export function dutySelfieExpired(name: string, timeCreated: unknown, cutoffMs: number): boolean {
  if (!DUTY_PATH.test(name)) return false;
  const t = typeof timeCreated === "string" ? Date.parse(timeCreated) : NaN;
  return Number.isFinite(t) && t < cutoffMs;
}

export interface CleanupResult {
  riders: number;
  scanned: number;
  deleted: number;
  /** Deletes that failed (left for the next full pass; QA D-9). */
  failed: number;
  /** Stopped at the time budget (or an error); the next run carries on from here. */
  resumeAfter: string | null;
}

/**
 * The listing `startOffset` that resumes after the rider folder `after`
 * ("riders/{uid}/"): its last "/" bumped to "0", the next character, so
 * every name inside that folder sorts before it and the next folder
 * ("riders/{uid}0…/", "riders/{uid2}/") doesn't (QA D-9: the listing
 * itself starts there; nothing is skipped in code).
 */
export function resumeOffset(after: string | null): string | undefined {
  if (!after || !/^riders\/[^/]+\/$/.test(after)) return undefined;
  return `${after.slice(0, -1)}0`;
}

export async function purgeOldDutySelfies(
  opts: { nowMs?: number; budgetMs?: number; bucketName?: string; startAfter?: string | null } = {},
): Promise<CleanupResult> {
  const started = Date.now();
  const budgetMs = opts.budgetMs ?? 420_000;
  const cutoffMs = (opts.nowMs ?? Date.now()) - DUTY_SELFIE_RETENTION_MS;
  const bucket = opts.bucketName ? getStorage().bucket(opts.bucketName) : getStorage().bucket();
  const stateRef = db.doc(STATE_DOC);
  const startAfter =
    opts.startAfter !== undefined ? opts.startAfter : (((await stateRef.get()).get("startAfter") as string | null | undefined) ?? null);
  const out: CleanupResult = { riders: 0, scanned: 0, deleted: 0, failed: 0, resumeAfter: null };
  let lastDone: string | null = startAfter;
  let stopped = false;
  let error: unknown = null;

  try {
    let riderPage: string | undefined;
    do {
      // One entry per rider folder, "riders/{uid}/" (the delimiter stops at
      // the first "/"), starting after the saved cursor.
      const [, next, resp] = await bucket.getFiles({
        prefix: "riders/",
        delimiter: "/",
        autoPaginate: false,
        maxResults: PAGE,
        pageToken: riderPage,
        startOffset: resumeOffset(startAfter),
      });
      // The filter on `offset` removes nothing on GCS (the listing already
      // started there); the Storage emulator ignores startOffset.
      const offset = resumeOffset(startAfter);
      const prefixes = ((resp as { prefixes?: string[] } | undefined)?.prefixes ?? []).filter(
        (p) => /^riders\/[^/]+\/$/.test(p) && (!offset || p >= offset),
      );
      for (const riderPrefix of prefixes) {
        if (Date.now() - started > budgetMs) {
          stopped = true;
          break;
        }
        out.riders += 1;
        let filePage: string | undefined;
        do {
          // Only this rider's duty/ folder is listed; kyc/ is never read.
          const [files, nextFiles] = await bucket.getFiles({
            prefix: `${riderPrefix}duty/`,
            autoPaginate: false,
            maxResults: PAGE,
            pageToken: filePage,
          });
          out.scanned += files.length;
          const expired = files.filter((f) => dutySelfieExpired(f.name, f.metadata?.timeCreated, cutoffMs));
          for (let i = 0; i < expired.length; i += 20) {
            // One failed delete doesn't stop the rest (QA D-9).
            const results = await Promise.allSettled(expired.slice(i, i + 20).map((f) => f.delete({ ignoreNotFound: true })));
            for (const [j, r] of results.entries()) {
              if (r.status === "fulfilled") out.deleted += 1;
              else {
                out.failed += 1;
                logger.warn("selfies.cleanup delete failed", { name: expired[i + j].name, error: String(r.reason) });
              }
            }
          }
          filePage = (nextFiles as { pageToken?: string } | null)?.pageToken;
        } while (filePage);
        lastDone = riderPrefix;
      }
      riderPage = stopped ? undefined : (next as { pageToken?: string } | null)?.pageToken;
    } while (riderPage);
  } catch (e) {
    // A listing failed: keep what's done, carry on from there next night.
    error = e;
    stopped = true;
  } finally {
    // Always saved (QA D-9). Stopped (budget or error): carry on after the
    // last finished rider next night. A finished pass starts from the top.
    out.resumeAfter = stopped ? lastDone : null;
    await stateRef.set({ startAfter: out.resumeAfter, lastRunAt: FieldValue.serverTimestamp(), lastResult: { ...out } });
  }
  logger.info("selfies.cleanup", { event: "selfies.cleanup", cutoff: new Date(cutoffMs).toISOString(), ...out, error: error ? String(error) : null });
  if (error) throw error;
  return out;
}

/** 03:00 India time, off-peak (asia-south1 via the global options). */
export const purgeDutySelfies = onSchedule(
  { schedule: "0 3 * * *", timeZone: "Asia/Kolkata", timeoutSeconds: 540 },
  async () => {
    await purgeOldDutySelfies();
  },
);
