import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logLifecycle } from "../shared/log";
import { cashToCollect } from "../wallet/model";
import { pushToDevices, tokensOf } from "../notifications/tokens";
import { logger } from "firebase-functions";
import { onDocumentWritten } from "firebase-functions/firestore";
import { HttpsError } from "firebase-functions/https";
import { onSchedule } from "firebase-functions/scheduler";
import { db } from "../shared/firebase";
import { RIDERS } from "../riders/model";
import { arrivalReset, bindRider, withdrawOffer } from "./effects";
import { pickupPoint } from "./earnings";
import {
  type Candidate,
  type DispatchState,
  FREE_PRESENCE_FIELDS,
  OFFERS,
  RIDER_CONFIG_DOC,
  distanceM,
  earningFor,
  isPoint,
  parseRiderConfig,
  pickRider,
  positionAtMs,
} from "./model";
import { HOT } from "../shared/scaling";

const ORDERS = "orders";
const OPEN = ["placed", "packed"];

const ms = (v: unknown) => (v instanceof Timestamp ? v.toMillis() : null);

export function candidateFrom(id: string, d: Record<string, unknown>): Candidate {
  const p = (d.presence ?? {}) as Record<string, unknown>;
  return {
    uid: id,
    lat: typeof p.lat === "number" ? p.lat : null,
    lng: typeof p.lng === "number" ? p.lng : null,
    // When lat/lng were last accepted (older docs: the heartbeat).
    pingAtMs: positionAtMs(p),
    // A rider on (or offered) a return pickup is busy too (returns/dispatch.ts).
    activeOrderId: (p.activeOrderId as string | null | undefined) ?? (p.activeReturnId as string | null | undefined) ?? null,
    offerOrderId: (p.offerOrderId as string | null | undefined) ?? (p.offerReturnId as string | null | undefined) ?? null,
    onBreakUntilMs: ms(p.onBreakUntil),
    idleSinceMs: ms(p.idleSince),
    inSlot: (ms(p.slotEndsAt) ?? 0) > Date.now(),
    codBalancePaise: typeof d.codBalancePaise === "number" ? d.codBalancePaise : 0,
  };
}

/** Riders whose pick turned out stale (busy since the query) before giving up. */
const PICK_RECHECKS = 3;

/**
 * Online, approved riders in the area with no order or return, held or
 * offered. `== null` doesn't match a missing field: riderSetOnline writes
 * the four as null (FREE_PRESENCE_FIELDS) and
 * scripts/backfill-b7-presence.ts filled older docs (firestore.indexes.json).
 */
export { FREE_PRESENCE_FIELDS };

export function freeRiders(serviceAreaId: string) {
  return db
    .collection(RIDERS)
    .where("serviceAreaId", "==", serviceAreaId)
    .where("status", "==", "approved")
    .where("presence.online", "==", true)
    .where("presence.activeOrderId", "==", null)
    .where("presence.offerOrderId", "==", null)
    .where("presence.activeReturnId", "==", null)
    .where("presence.offerReturnId", "==", null)
    .limit(100);
}

/** The picked rider, as read in the transaction, can still take the order. */
export function stillPickable(
  fresh: FirebaseFirestore.DocumentSnapshot,
  areaId: string,
  store: Parameters<typeof pickRider>[1],
  config: Parameters<typeof pickRider>[2],
  tried: readonly string[],
  nowMs: number,
  cash: Parameters<typeof pickRider>[5],
): boolean {
  const d = fresh.data();
  if (!d || d.status !== "approved" || d.serviceAreaId !== areaId) return false;
  if ((d.presence as Record<string, unknown> | undefined)?.online !== true) return false;
  return pickRider([candidateFrom(fresh.id, d)], store, config, tried, nowMs, cash) !== null;
}

interface Offered {
  riderId: string;
  tokens: string[];
  expiresAtMs: number;
}

/**
 * Offers an open, unassigned order to the best free rider in its area
 * (see pickRider), or flags it unassigned for ops. Safe to call any time:
 * it does nothing for orders that already have a rider or a live offer.
 */
export async function offerOrder(orderId: string, nowMs = Date.now()): Promise<Offered | null> {
  const orderRef = db.collection(ORDERS).doc(orderId);
  const offered = await db.runTransaction(async (tx) => {
    const [orderSnap, configSnap] = await Promise.all([tx.get(orderRef), tx.get(db.doc(RIDER_CONFIG_DOC))]);
    const o = orderSnap.data();
    if (!o || !OPEN.includes(o.status as string) || o.riderId) return null;
    const config = parseRiderConfig(configSnap.data());
    const state = (o.dispatch as { state?: DispatchState } | undefined)?.state;
    if (state === "manual" || state === "assigned" || state === "issue") return null;
    const offer = o.offer as { riderId?: string; expiresAt?: Timestamp } | undefined;
    if (offer?.riderId && (offer.expiresAt?.toMillis() ?? 0) > nowMs) return null;
    if (!config.dispatch.auto) {
      if (state !== "unassigned") {
        tx.update(orderRef, { dispatch: { state: "unassigned", updatedAt: FieldValue.serverTimestamp() } });
      }
      return null;
    }
    const tried = ((o.dispatch as { tried?: string[] } | undefined)?.tried ?? []).slice();
    if (offer?.riderId && !tried.includes(offer.riderId)) tried.push(offer.riderId);

    const store = await pickupPoint(tx, o);
    const cod = (o.payment as { method?: string } | undefined)?.method === "Cash on delivery";
    // The wallet may have paid part of a cash order.
    const collectPaise = cod ? cashToCollect(o) : 0;
    const areaId = (o.serviceAreaId as string | undefined) ?? "";
    const cash = { collectPaise, cashLimitPaise: config.cashLimitPaise };
    let pick: ReturnType<typeof pickRider> = null;
    let riderDoc: FirebaseFirestore.DocumentSnapshot | null = null;
    if (tried.length < config.dispatch.maxOffers && store) {
      // Free riders only, read outside the transaction (B7-2): pings write
      // these docs all the time, and a 100-doc read set made every offer
      // contend with them. The pick alone is re-read in the transaction
      // and re-checked, so two orders can't both offer to one rider.
      const candidates = (await freeRiders(areaId).get()).docs.map((r) => candidateFrom(r.id, r.data()));
      const skip = [...tried];
      for (let i = 0; i < PICK_RECHECKS && !pick; i++) {
        const next = pickRider(candidates, store, config.dispatch, skip, nowMs, cash);
        if (!next) break;
        const fresh = await tx.get(db.collection(RIDERS).doc(next.uid));
        if (stillPickable(fresh, areaId, store, config.dispatch, skip, nowMs, cash)) {
          pick = next;
          riderDoc = fresh;
        } else skip.push(next.uid);
      }
    }

    // Writes from here on.
    if (offer?.riderId) withdrawOffer(tx, orderId, offer.riderId);
    if (!pick) {
      // `attempts` spaces out the sweep's retries (sweepRetryDue).
      const attempts = ((o.dispatch as { attempts?: number } | undefined)?.attempts ?? 0) + 1;
      tx.update(orderRef, {
        offer: FieldValue.delete(),
        dispatch: { state: "unassigned", tried, attempts, updatedAt: FieldValue.serverTimestamp() },
      });
      return null;
    }
    const expiresAt = Timestamp.fromMillis(nowMs + config.dispatch.offerSeconds * 1000);
    const address = (o.address ?? {}) as Record<string, unknown>;
    const to = { lat: address.lat, lng: address.lng };
    const dropM = store && isPoint(to) ? distanceM(store, to) : 0;
    const allocations = (o.allocations as { storeId: string }[] | undefined) ?? [];
    const storeIds = [...new Set(allocations.map((a) => a.storeId))];
    tx.update(orderRef, {
      offer: { riderId: pick.uid, expiresAt, at: FieldValue.serverTimestamp() },
      dispatch: { state: "offered", tried: [...tried, pick.uid], updatedAt: FieldValue.serverTimestamp() },
    });
    if (!riderDoc) throw new Error("picked rider not read");
    tx.update(riderDoc.ref, { "presence.offerOrderId": orderId });
    tx.set(riderDoc.ref.collection(OFFERS).doc(orderId), {
      orderId,
      shortId: orderId.slice(0, 8).toUpperCase(),
      expiresAt,
      pickupDistanceM: pick.distanceM,
      dropDistanceM: dropM,
      dropArea: [address.area, address.city].filter((x) => typeof x === "string" && x).join(", "),
      storeIds,
      itemCount: ((o.items as { quantity?: number }[] | undefined) ?? []).reduce((n, i) => n + (i.quantity ?? 0), 0),
      collectPaise,
      cod,
      earningPaise:
        earningFor(config, (o.serviceAreaId as string) ?? "", dropM, new Date(nowMs)).totalPaise +
        Math.max(0, (o.tipPaise as number | undefined) ?? 0),
      at: FieldValue.serverTimestamp(),
    });
    return {
      riderId: pick.uid,
      tokens: tokensOf(riderDoc.data()),
      expiresAtMs: expiresAt.toMillis(),
    };
  });
  if (offered?.tokens.length) await pushOffer(offered.tokens, orderId, offered.expiresAtMs, offered.riderId);
  return offered;
}

/** Data-only, high priority: the app rings and shows the offer full-screen. */
async function pushOffer(tokens: string[], orderId: string, expiresAtMs: number, riderId: string): Promise<void> {
  const ref = db.collection(RIDERS).doc(riderId);
  const rider = await ref.get();
  const sent = await pushToDevices(ref, rider.data(), {
    data: { type: "offer", orderId, expiresAt: String(expiresAtMs) },
    android: { priority: "high", ttl: Math.max(1000, expiresAtMs - Date.now()) },
  });
  if (!sent) logger.warn("Offer push reached no device", { orderId, riderId, devices: tokens.length });
}

/** Accept (the order becomes theirs) or reject (it goes to the next rider). */
export async function respondOffer(uid: string, orderIdRaw: unknown, accept: unknown): Promise<{ ok: true }> {
  const orderId = typeof orderIdRaw === "string" && /^[\w-]{1,64}$/.test(orderIdRaw) ? orderIdRaw : null;
  if (!orderId || typeof accept !== "boolean") throw new HttpsError("invalid-argument", "Invalid request");
  const orderRef = db.collection(ORDERS).doc(orderId);
  const riderRef = db.collection(RIDERS).doc(uid);
  await db.runTransaction(async (tx) => {
    const [order, rider] = await Promise.all([tx.get(orderRef), tx.get(riderRef)]);
    const offer = order.get("offer") as { riderId?: string; expiresAt?: Timestamp } | undefined;
    const mine = offer?.riderId === uid;
    if (!mine || order.get("riderId")) {
      // Gone already (timed out, taken by ops): just tidy the rider's side.
      withdrawOffer(tx, orderId, uid);
      if (accept) throw new HttpsError("failed-precondition", "OFFER_GONE");
      return;
    }
    if (!accept) {
      withdrawOffer(tx, orderId, uid);
      tx.update(orderRef, { offer: FieldValue.delete() });
      return;
    }
    if ((offer.expiresAt?.toMillis() ?? 0) < Date.now() - 3000) {
      withdrawOffer(tx, orderId, uid);
      throw new HttpsError("failed-precondition", "OFFER_GONE");
    }
    if (rider.get("presence.activeOrderId") || rider.get("presence.activeReturnId")) {
      throw new HttpsError("failed-precondition", "FINISH_DELIVERY_FIRST");
    }
    bindRider(tx, orderId, uid);
    tx.update(orderRef, {
      riderId: uid,
      riderName: rider.get("fullName") ?? null,
      riderPhone: rider.get("phone") ?? null,
      riderAssignedAt: FieldValue.serverTimestamp(),
      riderStage: "accepted",
      ...arrivalReset(),
      offer: FieldValue.delete(),
      dispatch: {
        state: "assigned",
        tried: (order.get("dispatch.tried") as string[] | undefined) ?? [],
        updatedAt: FieldValue.serverTimestamp(),
      },
    });
  });
  logLifecycle("order.rider", { orderId, riderId: uid, step: accept ? "offer_accepted" : "offer_declined" });
  if (!accept) await offerOrder(orderId);
  return { ok: true };
}

/** Looks for riders for an area's waiting orders (a rider just came online). */
export async function dispatchWaiting(serviceAreaId: string): Promise<void> {
  const waiting = await db
    .collection(ORDERS)
    .where("dispatch.state", "==", "unassigned")
    .where("serviceAreaId", "==", serviceAreaId)
    .where("status", "in", OPEN)
    .limit(5)
    .get();
  for (const o of waiting.docs) {
    try {
      await offerOrder(o.id);
    } catch (e) {
      logger.warn("dispatchWaiting failed", { orderId: o.id, e });
    }
  }
}

/**
 * Starts the search when an order reaches the configured status
 * (placed or packed) without a rider.
 */
export const onOrderDispatch = onDocumentWritten({ ...HOT, document: "orders/{orderId}" }, async (event) => {
  const before = event.data?.before?.data();
  const after = event.data?.after?.data();
  if (!after || after.riderId || after.dispatch) return;
  if (!OPEN.includes(after.status as string) || before?.status === after.status) return;
  const config = parseRiderConfig((await db.doc(RIDER_CONFIG_DOC).get()).data());
  if (config.dispatch.assignAt === "packed" && after.status !== "packed") return;
  await offerOrder(event.params.orderId);
});

/**
 * Orders the sweep retries: open ones only (a cancelled order can keep
 * dispatch.state "unassigned"), the longest-waiting attempt first, so 50
 * stuck orders can't starve the rest (audit DA-10).
 */
export function waitingOrders(limit = 50) {
  return db
    .collection(ORDERS)
    .where("dispatch.state", "==", "unassigned")
    .where("status", "in", OPEN)
    .orderBy("dispatch.updatedAt")
    .limit(limit);
}

/**
 * Every minute: expired offers go to the next rider, waiting orders are
 * retried, and riders whose app stopped pinging go offline.
 */
export const dispatchSweep = onSchedule({ schedule: "every 1 minutes", timeoutSeconds: 120 }, async () => {
  const now = Timestamp.now();
  const [expired, waiting, stale] = await Promise.all([
    db.collection(ORDERS).where("dispatch.state", "==", "offered").where("offer.expiresAt", "<=", now).limit(50).get(),
    waitingOrders().get(),
    db
      .collection(RIDERS)
      .where("presence.online", "==", true)
      .where("presence.at", "<", Timestamp.fromMillis(now.toMillis() - 10 * 60_000))
      .limit(100)
      .get(),
  ]);
  const due = [...expired.docs, ...waiting.docs.filter((o) => sweepRetryDue(o.get("dispatch"), now.toMillis()))];
  for (const o of due) {
    if (!OPEN.includes(o.get("status") as string)) continue;
    try {
      await offerOrder(o.id, now.toMillis());
    } catch (e) {
      logger.warn("sweep offer failed", { orderId: o.id, e });
    }
  }
  for (const r of stale.docs) {
    const activeOrderId = r.get("presence.activeOrderId") as string | undefined;
    const activeReturnId = r.get("presence.activeReturnId") as string | undefined;
    if (activeOrderId || activeReturnId) {
      // Kept on their job, but silent for 10+ minutes mid-delivery: tell
      // ops (audit S8). Once per silence; a ping clears it (riderPing
      // rewrites presence).
      const alerted = (r.get("presence.silentAlertedAt") as Timestamp | undefined)?.toMillis() ?? 0;
      const lastPing = (r.get("presence.at") as Timestamp | undefined)?.toMillis() ?? 0;
      if (silentAlertDue(alerted, lastPing)) {
        logger.error("rider.silent", {
          event: "rider.silent",
          riderId: r.id,
          orderId: activeOrderId ?? null,
          returnId: activeReturnId ?? null,
          silentMinutes: Math.round((now.toMillis() - lastPing) / 60_000),
        });
        await r.ref.update({ "presence.silentAlertedAt": now });
        if (activeOrderId) {
          await db.collection(ORDERS).doc(activeOrderId).update({ "opsAlerts.riderSilent": now }).catch(() => undefined);
        }
      }
      continue;
    }
    await r.ref.update({ "presence.online": false, "presence.offlineReason": "no_signal" });
  }
});

/** Longest wait between the sweep's retries of one waiting order. */
export const SWEEP_MAX_BACKOFF_MS = 5 * 60_000;
/** The sweep runs every minute; a retry a few seconds early still counts. */
const SWEEP_SLACK_MS = 5_000;

/**
 * Whether the minute sweep should retry a waiting order now (B7-2): after
 * its n-th failed attempt it waits min(1 min × 2^(n−1), 5 min), so an
 * order nobody can take costs a few attempts an hour, not 60. A rider
 * coming online or ending a break retries at once (dispatchWaiting).
 * Orders without the fields (older, or set unassigned by ops) are due.
 */
export function sweepRetryDue(dispatch: unknown, nowMs: number): boolean {
  const d = (dispatch ?? {}) as { attempts?: unknown; updatedAt?: unknown };
  const lastMs = ms(d.updatedAt);
  const attempts = typeof d.attempts === "number" && d.attempts > 0 ? Math.floor(d.attempts) : 0;
  if (lastMs == null || attempts === 0) return true;
  const waitMs = Math.min(60_000 * 2 ** Math.min(attempts - 1, 10), SWEEP_MAX_BACKOFF_MS);
  return nowMs - lastMs >= waitMs - SWEEP_SLACK_MS;
}

/** One alert per silence: none yet, or the last one predates the last ping. */
export function silentAlertDue(alertedAtMs: number, lastPingMs: number): boolean {
  return alertedAtMs === 0 || alertedAtMs < lastPingMs;
}
