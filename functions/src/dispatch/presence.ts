import { type DocumentSnapshot, FieldValue, Timestamp } from "firebase-admin/firestore";
import { withToken } from "../notifications/tokens";
import { requireRider } from "./rider_auth";
import { slotPresence } from "./gigs";
import { HttpsError, onCall } from "firebase-functions/https";
import { requireUid } from "../shared/callable";
import { FINISHES_JOB, versionCodeOf } from "../shared/app_version";
import { db } from "../shared/firebase";
import { RIDERS } from "../riders/model";
import { FREE_PRESENCE_FIELDS, dispatchWaiting, respondOffer } from "./dispatch";
import { respondReturnOffer } from "../returns/dispatch";
import { istDayAndWeek } from "./earnings";
import {
  RIDER_CONFIG_DOC,
  distanceM,
  etaMinutes,
  idleHeartbeatMs,
  idlePingSkippable,
  isPoint,
  judgePing,
  parseRiderConfig,
  positionAtMs,
  readDrop,
  requirePoint,
  trackingSkippable,
} from "./model";
import { ttlCache } from "../shared/ttl_cache";
import { HOT } from "../shared/scaling";
import { requireDutySelfie } from "./selfie";

const ms = (v: unknown) => (v instanceof Timestamp ? v.toMillis() : null);

/** A batch or a transaction: both `set` the same way. */
type Writer = { set(ref: FirebaseFirestore.DocumentReference, data: FirebaseFirestore.DocumentData, options: FirebaseFirestore.SetOptions): unknown };

/** Adds the session's minutes to the rider's day (Home "login hours"). */
function addOnlineMinutes(rider: DocumentSnapshot, batch: Writer, nowMs: number) {
  const since = ms(rider.get("presence.onlineSince"));
  if (!since || nowMs <= since) return;
  const minutes = Math.min(24 * 60, Math.round((nowMs - since) / 60_000));
  const { day } = istDayAndWeek(new Date(nowMs));
  batch.set(rider.ref.collection("days").doc(day), { day, onlineMinutes: FieldValue.increment(minutes) }, { merge: true });
}

/**
 * Request: {online, lat?, lng?, accuracy?, selfie?}. Going online needs a
 * position and a fresh duty selfie ({path, score, noReference}, selfie.ts).
 */
export const riderSetOnline = onCall(async (request) => {
  // Going offline stops new work: allowed during maintenance and on old builds.
  const rider = await requireRider(request, { finishesJob: request.data?.online !== true });
  const online = request.data?.online === true;
  const now = Date.now();
  const batch = db.batch();
  if (online) {
    const p = requirePoint(request.data);
    if (request.data?.mocked === true) throw new HttpsError("failed-precondition", "MOCK_LOCATION");
    // Live selfie matched to the application selfie, every go-online.
    // Counted in this go-online write (a liveness-only pass), not before.
    const selfieCount = await requireDutySelfie(rider, request.data?.selfie);
    const wasOnline = rider.get("presence.online") === true;
    await fillFreePresenceNulls(rider);
    batch.update(rider.ref, {
      "presence.online": true,
      "presence.lat": p.lat,
      "presence.lng": p.lng,
      "presence.accuracy": p.accuracy,
      "presence.at": FieldValue.serverTimestamp(),
      "presence.posAt": FieldValue.serverTimestamp(),
      "presence.pending": FieldValue.delete(),
      "presence.onBreakUntil": null,
      "presence.offlineReason": null,
      ...(wasOnline ? {} : { "presence.onlineSince": FieldValue.serverTimestamp() }),
      ...(rider.get("presence.activeOrderId") ? {} : { "presence.idleSince": FieldValue.serverTimestamp() }),
      ...(await slotPresence(rider)),
      ...selfieCount,
    });
    await batch.commit();
    await dispatchWaiting((rider.get("serviceAreaId") as string) ?? "");
    return { online: true };
  }
  if (rider.get("presence.activeOrderId") || rider.get("presence.activeReturnId")) {
    throw new HttpsError("failed-precondition", "FINISH_DELIVERY_FIRST");
  }
  await takeRiderOffline(rider, "rider", now);
  return { online: false };
});

/**
 * dispatch's free-rider query matches `presence.activeOrderId == null`
 * (and the offer / return fields), which a missing field doesn't: writes
 * an explicit null for each one this rider's doc lacks (B7-2). In its own
 * transaction, so a job bound meanwhile is never overwritten. Nothing to
 * do (no read, no write) once the doc has all four.
 */
export async function fillFreePresenceNulls(rider: DocumentSnapshot): Promise<void> {
  if (FREE_PRESENCE_FIELDS.every((f) => rider.get(`presence.${f}`) !== undefined)) return;
  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(rider.ref);
    const patch: Record<string, null> = {};
    for (const f of FREE_PRESENCE_FIELDS) if (fresh.get(`presence.${f}`) === undefined) patch[`presence.${f}`] = null;
    if (Object.keys(patch).length) tx.update(rider.ref, patch);
  });
}

/**
 * Sets a rider offline the way "Go offline" does: counts the session's
 * login minutes, clears presence.online / onlineSince, records why, and
 * passes on any offer they were holding. The caller checks for an active
 * order or return first. The upgrade sweep uses the transactional
 * takeRiderOfflineIfIdle below (same writes, re-checked).
 */
export async function takeRiderOffline(rider: DocumentSnapshot, reason: string, nowMs = Date.now()): Promise<void> {
  const batch = db.batch();
  addOnlineMinutes(rider, batch, nowMs);
  batch.update(rider.ref, offlineFields(reason));
  await batch.commit();
  const offer = rider.get("presence.offerOrderId") as string | null | undefined;
  if (offer) await respondOffer(rider.id, offer, false);
  const returnOffer = rider.get("presence.offerReturnId") as string | null | undefined;
  if (returnOffer) await respondReturnOffer(rider.id, returnOffer, false);
}

const offlineFields = (reason: string) => ({
  "presence.online": false,
  "presence.onlineSince": null,
  "presence.offlineReason": reason,
});

/** What takeRiderOfflineIfIdle did. */
export type IdleOffline = "offline" | "not_online" | "active" | "offer";

/**
 * The upgrade sweep's way offline (admin/releases.ts): in one transaction,
 * re-reads the rider and takes them offline exactly as takeRiderOffline
 * does (login minutes, presence fields, reason) only if they are still
 * online, hold no order or return ("active") and no pending offer
 * ("offer"). Accepting an offer (bindRider) and making one (offerOrder /
 * offerReturn) write the rider doc in their own transactions, so they
 * can't slip in between this check and the write. A rider with a pending
 * offer is left alone rather than declined for them: declining is a second
 * transaction they could race by accepting. The offer expires or turns
 * into a job within seconds, and a second sweep (rerunAfterMs) catches an
 * idle rider then. Nothing runs outside the transaction.
 */
export async function takeRiderOfflineIfIdle(
  ref: FirebaseFirestore.DocumentReference,
  reason: string,
  nowMs = Date.now(),
): Promise<IdleOffline> {
  return db.runTransaction(async (tx) => {
    const rider = await tx.get(ref);
    if (rider.get("presence.online") !== true) return "not_online";
    if (rider.get("presence.activeOrderId") || rider.get("presence.activeReturnId")) return "active";
    if (rider.get("presence.offerOrderId") || rider.get("presence.offerReturnId")) return "offer";
    addOnlineMinutes(rider, tx, nowMs);
    tx.update(ref, offlineFields(reason));
    return "offline";
  });
}

/** Seconds between pings the server accepts (the app sends ~20–60 s). */
const MIN_PING_GAP_MS = 8_000;

/**
 * Request: {lat, lng, accuracy?}. Updates the rider's position; on a
 * delivery also the customer's live distance / ETA.
 * Response: {online, activeOrderId, offerOrderId, activeReturnId, offerReturnId}.
 * Never brings a rider online: an offline rider's ping changes nothing
 * (only riderSetOnline(true) does, and that is gated).
 */
export const riderPing = onCall(HOT, async (request) => {
  // Live position during a held job (customer ETA): never gated.
  const rider = await requireRider(request, FINISHES_JOB);
  const p = requirePoint(request.data);
  const presence = (rider.get("presence") ?? {}) as Record<string, unknown>;
  const state = {
    online: presence.online === true,
    activeOrderId: (presence.activeOrderId as string | null | undefined) ?? null,
    offerOrderId: (presence.offerOrderId as string | null | undefined) ?? null,
    // Return pickups (returns/dispatch.ts).
    activeReturnId: (presence.activeReturnId as string | null | undefined) ?? null,
    offerReturnId: (presence.offerReturnId as string | null | undefined) ?? null,
  };
  if (!state.online) return state;
  const now = Date.now();
  const lastMs = ms(presence.at);
  if (lastMs && now - lastMs < MIN_PING_GAP_MS) return state;
  const prev = isPoint({ lat: presence.lat, lng: presence.lng })
    ? { lat: presence.lat as number, lng: presence.lng as number }
    : null;
  const pendingRaw = (presence.pending ?? {}) as Record<string, unknown>;
  const pending = isPoint({ lat: pendingRaw.lat, lng: pendingRaw.lng })
    ? { lat: pendingRaw.lat as number, lng: pendingRaw.lng as number }
    : null;
  // presence.at is the heartbeat (every ping); presence.posAt is when
  // lat/lng were last accepted, so one bad fix can't freeze the position.
  const verdict = judgePing({
    prev,
    posAtMs: positionAtMs(presence),
    pending,
    next: p,
    mocked: request.data?.mocked === true,
    nowMs: now,
  });
  if (verdict !== "accept") {
    await rider.ref.update({
      "presence.at": FieldValue.serverTimestamp(),
      "presence.jumps": FieldValue.increment(1),
      ...(verdict === "pending" ? { "presence.pending": { lat: p.lat, lng: p.lng, at: FieldValue.serverTimestamp() } } : {}),
    });
    return state;
  }
  const slotCheckedMs = ms(presence.slotCheckedAt) ?? 0;
  const slotEndsMs = ms(presence.slotEndsAt);
  const recheckSlot = now - slotCheckedMs > 5 * 60_000 || (slotEndsMs != null && slotEndsMs <= now);
  const busy = !!(state.activeOrderId || state.activeReturnId);
  const skipInput = {
    busy,
    prev,
    next: p,
    posAtMs: positionAtMs(presence),
    nowMs: now,
    pending: pending != null,
    slotDue: recheckSlot,
  };
  // Riders online since before B7-2 never ran riderSetOnline's null fill,
  // so the free-rider query (`== null`) can't see them: this ping's own
  // write fills the missing fields (QA D-5), and is never skipped for it.
  const missingFree = FREE_PRESENCE_FIELDS.filter((f) => presence[f] === undefined);
  // Idle and standing still: nothing to write until the heartbeat (B7-3).
  // The config read (cached a minute) happens only when it could skip.
  if (!missingFree.length && idlePingSkippable({ ...skipInput, heartbeatMs: Number.MAX_SAFE_INTEGER })) {
    const { dispatch } = await riderConfig.get();
    if (idlePingSkippable({ ...skipInput, heartbeatMs: idleHeartbeatMs(dispatch.pingFreshSeconds) })) return state;
  }

  // On a delivery: the customer's live distance / ETA. The drop point is
  // kept on presence once the order is out for delivery, so only the
  // first ping after pickup reads the order (B7-3).
  let track: { to: { lat: number; lng: number }; write: boolean; orderId: string } | null = null;
  if (state.activeOrderId) {
    const saved = readDrop(presence.drop, state.activeOrderId);
    if (saved) {
      track = { to: saved, write: !trackingSkippable(saved.last, p, now), orderId: state.activeOrderId };
    } else {
      const order = await db.collection("orders").doc(state.activeOrderId).get();
      const a = (order.get("address") ?? {}) as Record<string, unknown>;
      const to = { lat: a.lat, lng: a.lng };
      if (order.get("status") === "out_for_delivery" && isPoint(to)) {
        track = { to, write: true, orderId: state.activeOrderId };
      }
    }
  }
  const accepted: Record<string, unknown> = {
    "presence.lat": p.lat,
    "presence.lng": p.lng,
    "presence.accuracy": p.accuracy,
    "presence.at": FieldValue.serverTimestamp(),
    "presence.posAt": FieldValue.serverTimestamp(),
    "presence.pending": FieldValue.delete(),
    ...(recheckSlot ? await slotPresence(rider, now) : {}),
    ...(track?.write
      ? {
          "presence.drop": {
            orderId: track.orderId,
            lat: track.to.lat,
            lng: track.to.lng,
            tLat: p.lat,
            tLng: p.lng,
            tAt: Timestamp.fromMillis(now),
          },
        }
      : {}),
  };
  await writeAcceptedPing(rider, accepted, missingFree);
  if (track?.write) {
    const d = distanceM(p, track.to);
    await db.collection("orders").doc(track.orderId).collection("tracking").doc("live").set({
      lat: p.lat,
      lng: p.lng,
      distanceM: d,
      etaMinutes: etaMinutes(d),
      at: FieldValue.serverTimestamp(),
      // The rider's position: deleted by the TTL policy a day after the
      // last ping (firestore.indexes.json fieldOverrides).
      expireAt: Timestamp.fromMillis(Date.now() + TRACKING_TTL_MS),
    });
  }
  return state;
});

/** Firestore's FAILED_PRECONDITION (a lastUpdateTime precondition that no longer holds). */
const FAILED_PRECONDITION = 9;

/**
 * riderPing's accepted-position write. When the doc lacks some of the
 * FREE_PRESENCE_FIELDS (QA D-5) the same update also sets them to null,
 * guarded by the doc's update time as read: if anything wrote the rider
 * since (an offer or job bound in between), the nulls could overwrite it,
 * so the position is written alone and the next ping fills them. No extra
 * write in the normal case.
 */
export async function writeAcceptedPing(
  rider: DocumentSnapshot,
  accepted: Record<string, unknown>,
  missingFree: readonly string[],
): Promise<"plain" | "filled" | "conflict"> {
  if (!missingFree.length || !rider.updateTime) {
    await rider.ref.update(accepted);
    return "plain";
  }
  const nulls = Object.fromEntries(missingFree.map((f) => [`presence.${f}`, null]));
  try {
    await rider.ref.update({ ...accepted, ...nulls }, { lastUpdateTime: rider.updateTime });
    return "filled";
  } catch (e) {
    if ((e as { code?: unknown })?.code !== FAILED_PRECONDITION) throw e;
    await rider.ref.update(accepted);
    return "conflict";
  }
}

/** config/riders for riderPing's heartbeat, a minute per instance. */
const riderConfig = ttlCache(60_000, async () => parseRiderConfig((await db.doc(RIDER_CONFIG_DOC).get()).data()));

/** Between emulator tests. */
export function clearRiderConfigCache(): void {
  riderConfig.clear();
}

/** How long the live position stays after the last ping. */
export const TRACKING_TTL_MS = 24 * 60 * 60 * 1000;

/** Request: {minutes: 0 | 15 | 30}. Pauses new offers; 0 ends the break. */
export const riderBreak = onCall(async (request) => {
  // Pauses or resumes offers while online: never gated (going online is).
  const rider = await requireRider(request, FINISHES_JOB);
  const minutes = request.data?.minutes;
  if (![0, 15, 30].includes(minutes)) throw new HttpsError("invalid-argument", "Invalid break");
  const until = minutes ? Timestamp.fromMillis(Date.now() + minutes * 60_000) : null;
  await rider.ref.update({ "presence.onBreakUntil": until });
  const offer = rider.get("presence.offerOrderId") as string | null | undefined;
  if (minutes && offer) await respondOffer(rider.id, offer, false);
  const returnOffer = rider.get("presence.offerReturnId") as string | null | undefined;
  if (minutes && returnOffer) await respondReturnOffer(rider.id, returnOffer, false);
  if (!minutes) await dispatchWaiting((rider.get("serviceAreaId") as string) ?? "");
  return { onBreakUntil: until?.toMillis() ?? null };
});

/**
 * Request: {token, appVersion, _vc?}. Where to ring new-order offers.
 * `appVersionCode` (the build, from `_vc`) is the version census for
 * website releases (null from builds before Batch 6S).
 */
export const riderRegisterDevice = onCall(async (request) => {
  const uid = requireUid(request, "partner");
  const token = typeof request.data?.token === "string" ? request.data.token.slice(0, 4096) : "";
  const appVersion = typeof request.data?.appVersion === "string" ? request.data.appVersion.slice(0, 20) : null;
  if (!token) throw new HttpsError("invalid-argument", "Invalid token");
  const ref = db.collection(RIDERS).doc(uid);
  const rider = await ref.get();
  if (!rider.exists) throw new HttpsError("permission-denied", "NOT_A_RIDER");
  // Every phone the rider is signed in on rings (newest last, at most 5).
  await ref.update({ fcmToken: token, pushTokens: withToken(rider.get("pushTokens"), token), appVersion, appVersionCode: versionCodeOf(request.data) });
  return { ok: true };
});

/** Request: {orderId, accept}. */
export const riderRespondOffer = onCall(HOT, async (request) => {
  // Already routed to this rider (accept or decline): never gated (amendment (b)).
  const rider = await requireRider(request, FINISHES_JOB);
  return respondOffer(rider.id, request.data?.orderId, request.data?.accept);
});

