import { type DocumentSnapshot, FieldValue, Timestamp, type Transaction } from "firebase-admin/firestore";
import { logLifecycle } from "../shared/log";
import { HttpsError, onCall } from "firebase-functions/https";
import { FINISHES_JOB } from "../shared/app_version";
import { db } from "../shared/firebase";
import { pushOrderCustomer } from "../push";
import { creditRiderDelivery } from "./effects";
import { deliveryEarning } from "./earnings";
import {
  CANNOT_DELIVER_REASONS,
  MAX_CODE_ATTEMPTS,
  type Point,
  type RiderStage,
  distanceM,
  isPoint,
  positionAtMs,
} from "./model";
import { notifySeller } from "../marketplace/seller_notify";
import { DROP_GEOFENCE_M, type PickupStop, STORE_GEOFENCE_M, allStopsPicked, stopReady } from "./pickups";
import { RESERVED_STORES, releaseReservation, reservedStoresOf } from "../catalog/reservations";
import { requireRider } from "./rider_auth";
import { RIDER_CONFIG_DOC, parseRiderConfig } from "./model";
import { updateOrderStatus } from "../admin/orders";
import { CUSTOMER_FAULT_REASONS, recordFailedDelivery } from "../admin/customers";
import { logger } from "firebase-functions";
import { PAYU_SECRETS } from "../payments/payu";
import type { Actor } from "../shared/roles";
import { type OpsData, opsRef, stopPoint } from "../orders/ops";

/**
 * The rider's steps on their active order:
 * accepted → (reached store → picked up, per store) → out for delivery →
 * arrived → delivered (code + cash) — or "can't deliver" → ops decides.
 * Status changes write an order event like ops' changes, so the customer
 * gets the same pushes and tracking timeline.
 */

const ORDERS = "orders";

interface Ctx {
  order: DocumentSnapshot;
  data: Record<string, unknown>;
  rider: DocumentSnapshot;
}

function orderIdOf(raw: unknown): string {
  if (typeof raw !== "string" || !/^[\w-]{1,64}$/.test(raw)) {
    throw new HttpsError("invalid-argument", "Invalid orderId");
  }
  return raw;
}

/** Runs `step` in a transaction on the rider's own, still-open order. */
export async function onMyOrder<T>(
  riderId: string,
  orderIdRaw: unknown,
  step: (tx: Transaction, c: Ctx) => Promise<T>,
): Promise<T> {
  const orderRef = db.collection(ORDERS).doc(orderIdOf(orderIdRaw));
  let steps: string[] = [];
  const result = await db.runTransaction(async (tx) => {
    steps = [];
    stepsOf.set(tx, steps);
    const [order, rider] = await Promise.all([tx.get(orderRef), tx.get(db.collection("riders").doc(riderId))]);
    if (!order.exists || order.get("riderId") !== riderId) {
      throw new HttpsError("permission-denied", "NOT_YOUR_ORDER");
    }
    const status = order.get("status") as string;
    if (status === "cancelled") throw new HttpsError("failed-precondition", "ORDER_CANCELLED");
    if (status === "delivered") throw new HttpsError("failed-precondition", "ALREADY_DELIVERED");
    return step(tx, { order, data: order.data()!, rider });
  });
  // After commit, so a retried transaction logs once.
  for (const s of steps) logLifecycle("order.rider", { orderId: orderRef.id, riderId, step: s });
  return result;
}

/** Events written by each rider transaction, logged once it commits. */
const stepsOf = new WeakMap<Transaction, string[]>();

const stageOf = (d: Record<string, unknown>) => (d.riderStage as RiderStage | undefined) ?? "accepted";

export function event(tx: Transaction, order: DocumentSnapshot, status: string, by: string, note?: string) {
  stepsOf.get(tx)?.push(status);
  tx.create(order.ref.collection("events").doc(), {
    status,
    createdAt: FieldValue.serverTimestamp(),
    by,
    ...(note ? { note } : {}),
  });
}

/** Stores still to visit (an order can be filled from several). */
export function storesOf(d: Record<string, unknown>): string[] {
  if (Array.isArray(d.pickupOrder) && d.pickupOrder.length) return d.pickupOrder as string[];
  const allocations = (d.allocations as { storeId?: string }[] | undefined) ?? [];
  return [...new Set(allocations.map((a) => a.storeId).filter((s): s is string => !!s))];
}

type Stops = Record<string, Partial<PickupStop> & { pickedAt?: unknown; reachedAt?: unknown }>;

function storeIdFor(data: Record<string, unknown>, raw: unknown): string {
  const stores = storesOf(data);
  const storeId = typeof raw === "string" ? raw : stores[0];
  if (stores.length && !stores.includes(storeId)) throw new HttpsError("invalid-argument", "Invalid store");
  return storeId ?? "store";
}

/**
 * The rider's position from their last accepted ping, if recent enough.
 * Judged by presence.posAt (a refused fix still refreshes the `at` heartbeat).
 */
export function freshPosition(rider: DocumentSnapshot, maxAgeMs: number, nowMs = Date.now()): Point | null {
  const p = (rider.get("presence") ?? {}) as Record<string, unknown>;
  const at = positionAtMs(p);
  const fresh = at != null && nowMs - at <= maxAgeMs;
  return fresh && isPoint({ lat: p.lat, lng: p.lng }) ? { lat: p.lat as number, lng: p.lng as number } : null;
}

const POSITION_MAX_AGE_MS = 3 * 60_000;

/**
 * Request: {orderId, storeId?}. At a marketplace seller's shop the rider
 * must really be there (last ping within 150 m, mocked locations are
 * already refused by riderPing); the seller is told the rider arrived.
 */
export const riderReachedStore = onCall(async (request) => {
  const rider = await requireRider(request, FINISHES_JOB);
  const res = await onMyOrder(rider.id, request.data?.orderId, async (tx, { order, data, rider: r }) => {
    if (!["accepted", "at_store"].includes(stageOf(data))) throw new HttpsError("failed-precondition", "WRONG_STEP");
    const storeId = storeIdFor(data, request.data?.storeId);
    const stop = ((data.pickups ?? {}) as Stops)[storeId];
    if (stop?.otpRequired) {
      const here = freshPosition(r, POSITION_MAX_AGE_MS);
      if (!here) throw new HttpsError("failed-precondition", "LOCATION_NEEDED");
      // The shop's position: private/ops (Batch 3), else the stop's own (older orders).
      const ops = await tx.get(opsRef(order.ref));
      const shop = stopPoint(storeId, stop, ops.data());
      if (shop && distanceM(here, shop) > STORE_GEOFENCE_M) {
        throw new HttpsError("failed-precondition", "NOT_AT_STORE", { distanceM: Math.round(distanceM(here, shop)) });
      }
    }
    tx.update(order.ref, {
      riderStage: "at_store",
      [`pickups.${storeId}.reachedAt`]: FieldValue.serverTimestamp(),
    });
    return { ok: true, sellerId: stop?.otpRequired ? (stop.sellerId ?? null) : null, orderId: order.id };
  });
  if (res.sellerId) await notifySeller(res.sellerId, res.orderId, "rider_arrived");
  return { ok: true };
});

/**
 * Marks a stop collected inside a transaction and, after the last one,
 * sends the order out for delivery. Shared by riderPickUp (Zyppi stores)
 * and storeConfirmPickup (sellers' shops, after the pickup code).
 */
export function completePickup(
  tx: Transaction,
  order: DocumentSnapshot,
  data: Record<string, unknown>,
  storeId: string,
  by: string,
): { outForDelivery: boolean; remainingStores: string[] } {
  const stores = storesOf(data);
  const pickups = (data.pickups ?? {}) as Stops;
  const done = new Set(Object.entries(pickups).filter(([, v]) => v?.pickedAt).map(([k]) => k));
  done.add(storeId);
  const allDone = allStopsPicked(stores, done);
  // The goods left the shelf: no longer held for this order. Once ops (or
  // a status change) took the order out, nothing is left to release.
  const stillHeld = releaseReservation(tx, data, allDone ? reservedStoresOf(data) : [storeId]);
  tx.update(order.ref, {
    [RESERVED_STORES]: stillHeld,
    [`pickups.${storeId}.pickedAt`]: FieldValue.serverTimestamp(),
    ...(pickups[storeId] ? { [`pickups.${storeId}.status`]: "picked" } : {}),
    ...(allDone
      ? {
          status: "out_for_delivery",
          outForDeliveryAt: FieldValue.serverTimestamp(),
          riderStage: "picked_up",
          updatedAt: FieldValue.serverTimestamp(),
        }
      : { riderStage: "at_store" }),
  });
  if (allDone) event(tx, order, "out_for_delivery", by);
  return { outForDelivery: allDone, remainingStores: stores.filter((s) => !done.has(s)) };
}

/**
 * Request: {orderId, storeId?}. A Zyppi store's stop, once ops packed the
 * order. A seller's shop is confirmed by the seller entering the rider's
 * pickup code (storeConfirmPickup), never by the rider alone.
 */
export const riderPickUp = onCall(async (request) => {
  const rider = await requireRider(request, FINISHES_JOB);
  return onMyOrder(rider.id, request.data?.orderId, async (tx, { order, data }) => {
    if (!["accepted", "at_store"].includes(stageOf(data))) throw new HttpsError("failed-precondition", "WRONG_STEP");
    const storeId = storeIdFor(data, request.data?.storeId);
    const stop = ((data.pickups ?? {}) as Stops)[storeId];
    if (stop?.otpRequired) throw new HttpsError("failed-precondition", "PICKUP_CODE_REQUIRED");
    if (!stopReady(stop, data.status as string)) throw new HttpsError("failed-precondition", "NOT_PACKED_YET");
    return { ok: true, ...completePickup(tx, order, data, storeId, rider.id) };
  });
});

/**
 * Whether "arrived" starts the door wait (audit D-3): the rider's last
 * accepted position must be within DROP_GEOFENCE_M of the customer's pin,
 * on the first call there (a far call before it doesn't count). `far` is
 * what ops see on the order (arrivedFar) when it isn't near, or when the
 * address has no pin (then it counts, as before).
 */
export function judgeArrival(o: {
  here: Point | null;
  drop: Point | null;
  /** riderStage is already at_customer (an earlier call). */
  atCustomer: boolean;
  /** riderArrivedAt is already set. */
  hasArrivedAt: boolean;
}): { startWait: boolean; far: { distanceM: number | null; noCoords?: true } | null } {
  const firstNear = !o.atCustomer || !o.hasArrivedAt;
  if (!o.drop) return { startWait: firstNear, far: { distanceM: null, noCoords: true } };
  if (!o.here) return { startWait: false, far: { distanceM: null } };
  const d = distanceM(o.here, o.drop);
  return d <= DROP_GEOFENCE_M ? { startWait: firstNear, far: null } : { startWait: false, far: { distanceM: d } };
}

/**
 * Request: {orderId}. Tells the customer their rider is outside. Only an
 * arrival near the drop starts the door wait (riderArrivedAt) and pushes
 * the customer; a far one still moves the rider's screen on.
 */
export const riderArrived = onCall(async (request) => {
  const rider = await requireRider(request, FINISHES_JOB);
  const res = await onMyOrder(rider.id, request.data?.orderId, async (tx, { order, data, rider: r }) => {
    if (data.status !== "out_for_delivery") throw new HttpsError("failed-precondition", "WRONG_STEP");
    // After "can't deliver" (audit D-9 follow-up): a late, queued "arrived"
    // must not move a returning order back to the door.
    if (stageOf(data) === "returning") throw new HttpsError("failed-precondition", "WRONG_STEP");
    const a = (data.address ?? {}) as Record<string, unknown>;
    const drop = isPoint({ lat: a.lat, lng: a.lng }) ? { lat: a.lat as number, lng: a.lng as number } : null;
    const arrival = judgeArrival({
      here: freshPosition(r, POSITION_MAX_AGE_MS),
      drop,
      atCustomer: stageOf(data) === "at_customer",
      hasArrivedAt: data.riderArrivedAt != null,
    });
    const first = arrival.startWait;
    tx.update(order.ref, {
      riderStage: "at_customer",
      ...(first ? { riderArrivedAt: FieldValue.serverTimestamp() } : {}),
      ...(arrival.far
        ? { arrivedFar: { ...arrival.far, at: FieldValue.serverTimestamp() } }
        : // Near now: an earlier far arrival no longer needs ops' eye.
          data.arrivedFar != null
          ? { arrivedFar: FieldValue.delete() }
          : {}),
    });
    // Already running (an earlier near arrival) counts too.
    const waitStarted = first || data.riderArrivedAt != null;
    return { ok: true, first, waitStarted, distanceM: arrival.far?.distanceM ?? null, orderId: order.id };
  });
  if (res.first) {
    await pushOrderCustomer(
      res.orderId,
      { title: "Your rider is here", body: "Your Zyppi order is at your door. Keep your delivery code ready." },
      { status: "rider_arrived" },
    );
  }
  // waitStarted: the door wait is running; otherwise distanceM is how far
  // from the pin (null: no fresh position). Old apps ignore both.
  return {
    ok: true,
    waitStarted: res.waitStarted,
    distanceM: res.distanceM == null ? null : Math.round(res.distanceM),
  };
});

/**
 * Request: {orderId, code, cashCollected}. The customer's 4-digit code
 * (orders/{id}/private/handover) must match; cash orders must confirm the
 * cash. Delivers the order and credits the rider (counters, cash, pay, tip).
 */
export const riderDeliver = onCall(async (request) => {
  const rider = await requireRider(request, FINISHES_JOB);
  const code = typeof request.data?.code === "string" ? request.data.code.trim() : "";
  if (!/^\d{4}$/.test(code)) throw new HttpsError("invalid-argument", "WRONG_CODE");
  const outcome = await onMyOrder(rider.id, request.data?.orderId, async (tx, { order, data, rider: r }) => {
    if (data.status !== "out_for_delivery") throw new HttpsError("failed-precondition", "WRONG_STEP");
    const handoverRef = order.ref.collection("private").doc("handover");
    const handover = await tx.get(handoverRef);
    const attempts = (handover.get("attempts") as number | undefined) ?? 0;
    if (attempts >= MAX_CODE_ATTEMPTS) throw new HttpsError("failed-precondition", "CODE_LOCKED");
    // No code on file (audit D-15): fail closed. Every order gets one when
    // it's placed (quote.ts); without it ops complete the order from admin.
    const expected = handover.get("code") as string | undefined;
    if (typeof expected !== "string" || !expected) throw new HttpsError("failed-precondition", "NO_HANDOVER_CODE");
    if (expected !== code) {
      tx.set(handoverRef, { attempts: FieldValue.increment(1) }, { merge: true });
      return { wrong: true, left: MAX_CODE_ATTEMPTS - attempts - 1 };
    }
    const cod = (data.payment as { method?: string } | undefined)?.method === "Cash on delivery";
    if (cod && request.data?.cashCollected !== true) throw new HttpsError("failed-precondition", "COLLECT_CASH");
    const extra = await deliveryEarning(tx, order.ref, data, r);
    tx.update(order.ref, {
      status: "delivered",
      deliveredAt: FieldValue.serverTimestamp(),
      riderStage: "delivered",
      updatedAt: FieldValue.serverTimestamp(),
      ...(cod ? { "payment.status": "succeeded" } : {}),
    });
    creditRiderDelivery(tx, order.ref, data, r, rider.id, extra);
    event(tx, order, "delivered", rider.id);
    return { wrong: false, left: MAX_CODE_ATTEMPTS };
  });
  if (outcome.wrong) {
    // Not an exception: the attempt counter must be saved.
    throw new HttpsError("invalid-argument", outcome.left > 0 ? "WRONG_CODE" : "CODE_LOCKED", { left: outcome.left });
  }
  return { ok: true };
});

/**
 * Request: {orderId, reason, note?}. The rider can't complete the drop;
 * ops sees it on the Dispatch board and cancels, reschedules or reassigns,
 * or the rider brings it back (riderReturnedToStore). "Customer
 * unreachable" only after waiting `waitMinutes` at the door (riderArrived).
 */
export const riderCannotDeliver = onCall(async (request) => {
  const rider = await requireRider(request, FINISHES_JOB);
  const reason = request.data?.reason;
  if (!(CANNOT_DELIVER_REASONS as readonly string[]).includes(reason)) {
    throw new HttpsError("invalid-argument", "Invalid reason");
  }
  const note = typeof request.data?.note === "string" ? request.data.note.trim().slice(0, 300) : "";
  return onMyOrder(rider.id, request.data?.orderId, async (tx, { order, data }) => {
    if (data.status !== "out_for_delivery") throw new HttpsError("failed-precondition", "WRONG_STEP");
    if (stageOf(data) === "returning") {
      // A retry whose first answer was lost: same reason = already done.
      const before = (data.cannotDeliver as { reason?: unknown } | undefined)?.reason;
      if (before === reason) return { ok: true };
      throw new HttpsError("failed-precondition", "WRONG_STEP");
    }
    if (reason === "customer_unreachable") {
      const config = parseRiderConfig((await tx.get(db.doc(RIDER_CONFIG_DOC))).data());
      // Only once at the door: before "arrived" the full wait is left (a
      // reassigned order starts over, see arrivalReset).
      const arrivedAt = stageOf(data) === "at_customer" ? data.riderArrivedAt : undefined;
      const left = doorWaitLeftMs(arrivedAt, config.waitMinutes, Date.now());
      if (left > 0) throw new HttpsError("failed-precondition", "WAIT_AT_DOOR", { secondsLeft: Math.ceil(left / 1000) });
    }
    tx.update(order.ref, {
      riderStage: "returning",
      cannotDeliver: { reason, note: note || null, at: FieldValue.serverTimestamp(), riderId: rider.id },
      dispatch: { state: "issue", updatedAt: FieldValue.serverTimestamp() },
    });
    return { ok: true };
  });
});

/** Steps the rider app keeps offline (offline_queue.dart, PendingAction.kind). */
export const QUEUED_STEP_KINDS = ["arrived", "deliver"] as const;
/** A queued step's time may run this far ahead of the server clock. */
const QUEUED_AT_SKEW_MS = 5 * 60_000;
/** Older than this, the report is refused (the app drops it). */
const QUEUED_AT_MAX_AGE_MS = 7 * 86_400_000;

/** Validates riderReportStaleStep's {kind, queuedAt}. */
export function parseStaleStep(raw: unknown, nowMs: number): { kind: string; queuedAtMs: number } {
  const d = (raw ?? {}) as { kind?: unknown; queuedAt?: unknown };
  if (typeof d.kind !== "string" || !(QUEUED_STEP_KINDS as readonly string[]).includes(d.kind)) {
    throw new HttpsError("invalid-argument", "Invalid kind");
  }
  const at = d.queuedAt;
  if (typeof at !== "number" || !Number.isFinite(at) || at > nowMs + QUEUED_AT_SKEW_MS || at < nowMs - QUEUED_AT_MAX_AGE_MS) {
    throw new HttpsError("invalid-argument", "Invalid queuedAt");
  }
  return { kind: d.kind, queuedAtMs: Math.round(at) };
}

/**
 * Request: {orderId, kind, queuedAt} (ms). A step the rider app queued
 * offline ("arrived" / "deliver") expired before it could be sent (audit
 * D-9): ops see `staleStep` on the order and an order event. Never changes
 * the order's status or stage. A closed order (cancelled / delivered) is
 * left alone: {ok: true, ignored: true}.
 */
export const riderReportStaleStep = onCall(async (request) => {
  const rider = await requireRider(request, FINISHES_JOB);
  const { kind, queuedAtMs } = parseStaleStep(request.data, Date.now());
  const orderRef = db.collection(ORDERS).doc(orderIdOf(request.data?.orderId));
  const ignored = await db.runTransaction(async (tx) => {
    const order = await tx.get(orderRef);
    if (!order.exists || order.get("riderId") !== rider.id) {
      throw new HttpsError("permission-denied", "NOT_YOUR_ORDER");
    }
    const status = order.get("status") as string;
    if (status === "cancelled" || status === "delivered") return true;
    const queuedAt = Timestamp.fromMillis(queuedAtMs);
    tx.update(orderRef, {
      staleStep: { kind, queuedAt, reportedAt: FieldValue.serverTimestamp(), riderId: rider.id },
    });
    // No `status` field: an order event with one pushes the customer (push.ts).
    tx.create(orderRef.collection("events").doc(), {
      type: "stale_step",
      kind,
      queuedAt,
      createdAt: FieldValue.serverTimestamp(),
      by: rider.id,
      note: `Rider's offline "${kind}" step expired before it was sent`,
    });
    return false;
  });
  logLifecycle("order.rider", { orderId: orderRef.id, riderId: rider.id, step: `stale_${kind}`, ignored });
  return ignored ? { ok: true, ignored: true } : { ok: true };
});

/**
 * Milliseconds the rider must still wait at the door (0 = can give up).
 * Never arrived (riderArrived not called): the full wait.
 */
export function doorWaitLeftMs(arrivedAt: unknown, waitMinutes: number, nowMs: number): number {
  const at = arrivedAt as { toMillis?: () => number } | undefined;
  if (typeof at?.toMillis !== "function") return waitMinutes * 60_000;
  return Math.max(0, at.toMillis() + waitMinutes * 60_000 - nowMs);
}

/** Identity for automatic cancels after a failed delivery (audit, cancelledBy). */
export const FAILED_DELIVERY_ACTOR: Actor = { uid: "system:failed_delivery", role: "ops", email: null };

/**
 * Request: {orderId}. After "can't deliver", the rider is back at a store
 * of the order (last ping within 150 m): the order is cancelled like an
 * ops cancel (stock back on the shelf, wallet / online refund, seller
 * reversal) and the rider is paid for the trip (config.cancelledTripPercent).
 */
export const riderReturnedToStore = onCall({ secrets: PAYU_SECRETS }, async (request) => {
  const rider = await requireRider(request, FINISHES_JOB);
  const orderId = orderIdOf(request.data?.orderId);
  let customerId = null as string | null; // set in the guard (inside the transaction)
  // Stop positions (Batch 3: private/ops) never change after checkout, so
  // they're read before the cancel's transaction (its guard is synchronous).
  const ops = (await opsRef(orderId).get()).data();
  const result = await updateOrderStatus(
    FAILED_DELIVERY_ACTOR,
    { orderId, status: "cancelled", reason: "Delivery failed: returned to store" },
    undefined,
    (d) => {
      if (d.riderId !== rider.id) throw new HttpsError("permission-denied", "NOT_YOUR_ORDER");
      if (d.status === "cancelled") throw new HttpsError("failed-precondition", "ORDER_CANCELLED");
      if (d.riderStage !== "returning") throw new HttpsError("failed-precondition", "WRONG_STEP");
      const here = freshPosition(rider, POSITION_MAX_AGE_MS);
      if (!here) throw new HttpsError("failed-precondition", "LOCATION_NEEDED");
      if (!nearAnyStore(d, here, ops)) throw new HttpsError("failed-precondition", "NOT_AT_STORE");
      // Only failures that were the customer's doing count (audit C-4).
      const reason = (d.cannotDeliver as { reason?: string } | undefined)?.reason;
      customerId = typeof d.userId === "string" && CUSTOMER_FAULT_REASONS.includes(reason ?? "") ? d.userId : null;
    },
  );
  // Cancelled: counts towards turning the customer's cash on delivery off.
  // A repeat call is refused above (ORDER_CANCELLED), so once. The cancel
  // has committed: a counter failure is logged, never shown to the rider.
  if (customerId) {
    try {
      await recordFailedDelivery(customerId);
    } catch (e) {
      logger.error("failed delivery not counted", { event: "order.failed_delivery_count", orderId, error: String(e) });
    }
  }
  return result;
});

/**
 * True when `here` is within the geofence of one of the order's pickup
 * stops (or it has no known store positions). Positions come from `ops`
 * (orders/{id}/private/ops, Batch 3) first, else the stops' own fields.
 */
export function nearAnyStore(order: Record<string, unknown>, here: Point, ops: OpsData = null): boolean {
  const pickups = (order.pickups ?? {}) as Stops;
  const shops = Object.entries(pickups)
    .map(([id, p]) => stopPoint(id, p, ops))
    .filter((p): p is Point => !!p && isPoint(p));
  return !shops.length || shops.some((shop) => distanceM(here, shop) <= STORE_GEOFENCE_M);
}
