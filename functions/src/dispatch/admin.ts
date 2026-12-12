import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/https";
import { writeAudit } from "../shared/audit";
import { requireString } from "../shared/callable";
import { db } from "../shared/firebase";
import { requireRole } from "../shared/roles";
import { RIDERS } from "../riders/model";
import { RIDER_CONFIG_DOC, parseRiderConfig } from "./model";
import { SELFIE_REVIEW_CLEAR_MS } from "./selfie";

/**
 * Request: a full RiderConfig (admin → Rider settings). Values are
 * clamped to safe ranges by parseRiderConfig; what's saved is returned.
 */
export const adminSaveRiderConfig = onCall(async (request) => {
  const actor = requireRole(request, ["ops"]);
  if (!request.data || typeof request.data !== "object") {
    throw new HttpsError("invalid-argument", "Invalid settings");
  }
  const ref = db.doc(RIDER_CONFIG_DOC);
  const after = parseRiderConfig(request.data as Record<string, unknown>);
  await db.runTransaction(async (tx) => {
    const before = await tx.get(ref);
    tx.set(ref, { ...after, updatedAt: FieldValue.serverTimestamp(), updatedBy: actor.uid });
    writeAudit(actor, { action: "riders.config", target: RIDER_CONFIG_DOC, before: before.data() ?? null, after }, tx);
  });
  return after;
});

/**
 * Request: {riderId}. Ops looked at the rider's liveness-only selfies
 * (riders/{uid}/selfies, review: true) and let them go online without a
 * face match for SELFIE_REVIEW_CLEAR_MS more (selfie.ts, audit D-1).
 * Response: {clearedUntil} (ms).
 */
export const adminClearSelfieReview = onCall(async (request) => {
  const actor = requireRole(request, ["ops"]);
  const riderId = requireString(request.data?.riderId, "riderId");
  const ref = db.collection(RIDERS).doc(riderId);
  const clearedUntil = Timestamp.fromMillis(Date.now() + SELFIE_REVIEW_CLEAR_MS);
  await db.runTransaction(async (tx) => {
    const rider = await tx.get(ref);
    if (!rider.exists) throw new HttpsError("not-found", "Rider not found");
    const after = { clearedUntil, by: actor.uid, at: FieldValue.serverTimestamp() };
    tx.update(ref, { selfieReview: after });
    writeAudit(
      actor,
      {
        action: "rider.selfie_review_clear",
        target: ref.path,
        before: rider.get("selfieReview") ?? null,
        after: { clearedUntil: clearedUntil.toMillis() },
      },
      tx,
    );
  });
  return { clearedUntil: clearedUntil.toMillis() };
});
