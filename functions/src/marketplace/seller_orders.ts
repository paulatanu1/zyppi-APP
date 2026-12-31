import { createHash } from "node:crypto";
import { logLifecycle } from "../shared/log";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { onDocumentWritten } from "firebase-functions/firestore";
import { HttpsError, onCall } from "firebase-functions/https";
import { onSchedule } from "firebase-functions/scheduler";
import { onTaskDispatched } from "firebase-functions/tasks";
import { enqueueSafely, taskId } from "../shared/tasks";
import { completePickup, event } from "../dispatch/delivery";
import { MAX_CODE_ATTEMPTS } from "../dispatch/model";
import { PICKUP_CODES, type PickupStop, sellerOnlyOrderReady } from "../dispatch/pickups";
import { writeAudit } from "../shared/audit";
import { FINISHES_JOB, requireCurrentBuild, versionCodeOf } from "../shared/app_version";
import { db } from "../shared/firebase";
import { type Actor, requireRole } from "../shared/roles";
import { MARKETPLACE_CONFIG_DOC, SELLERS } from "./model";
import { notifySeller, stopSellerRing } from "./seller_notify";
import { requireSeller } from "./sellers";
import { updateOrderStatus } from "../admin/orders";
import { PAYU_SECRETS } from "../payments/payu";
import { logger } from "firebase-functions";
import { marketplaceConfigFrom } from "./ranking";
import { WHOLE_ORDER, dropSellers, lineKey } from "../orders/partial_cancel";
import { rateLimit } from "../shared/rate_limit";
import { type OpsData, lineAmounts, opsRef } from "../orders/ops";

/**
 * A marketplace seller's side of an order (docs/MARKETPLACE.md → Seller
 * app): accept or say they can't fulfil it (before accepting; the order is
 * cancelled and refunded), mark ready, hand
 * over to the rider by entering the rider's pickup code, report an item
 * problem. Sellers never read orders/{id} (it holds the customer's
 * details): they get a projection at sellers/{id}/orders/{orderId}.
 */

const ORDERS = "orders";

type Stops = Record<string, Partial<PickupStop> & { reachedAt?: unknown; pickedAt?: unknown }>;

function orderIdOf(raw: unknown): string {
  if (typeof raw !== "string" || !/^[\w-]{1,64}$/.test(raw)) throw new HttpsError("invalid-argument", "Invalid orderId");
  return raw;
}

/** This seller's stops in the order. */
export function myStops(pickups: Stops, sellerId: string): string[] {
  return Object.entries(pickups)
    .filter(([, s]) => s?.otpRequired && s.sellerId === sellerId)
    .map(([id]) => id);
}

/** Request: {orderId}. Idempotent; an accepted order can't be cancelled by the seller. */
export const sellerAcceptOrder = onCall(async (request) => {
  // Already routed to this shop: never gated (amendment (b)).
  const me = await requireSeller(request, undefined, FINISHES_JOB);
  rateLimit("sellerAcceptOrder", me.uid);
  const ref = db.collection(ORDERS).doc(orderIdOf(request.data?.orderId));
  const res = await db.runTransaction(async (tx) => {
    const order = await tx.get(ref);
    const status = (order.get("sellerStatus") ?? {}) as Record<string, string>;
    if (!order.exists || !(me.sellerId in status)) throw new HttpsError("permission-denied", "NOT_YOUR_ORDER");
    if (order.get("status") === "cancelled") throw new HttpsError("failed-precondition", "ORDER_CANCELLED");
    if (status[me.sellerId] !== "pending") return { ok: true, status: status[me.sellerId] };
    const stops = myStops((order.get("pickups") ?? {}) as Stops, me.sellerId);
    const stillPending = Object.entries(status).some(([id, s]) => id !== me.sellerId && s === "pending");
    tx.update(ref, {
      [`sellerStatus.${me.sellerId}`]: "accepted",
      [`sellerAcceptedAt.${me.sellerId}`]: FieldValue.serverTimestamp(),
      ...Object.fromEntries(stops.map((s) => [`pickups.${s}.status`, "accepted"])),
      ...(stillPending ? {} : { sellersPending: false }),
    });
    return { ok: true, status: "accepted" };
  });
  logLifecycle("order.seller", { orderId: ref.id, sellerId: me.sellerId, step: res.status });
  return res;
});

/** Why a seller can't take an order (seller app). */
export const SELLER_REJECT_REASONS = ["out_of_stock", "shop_closing", "too_busy", "other"] as const;

/** Identity for cancels the seller or the accept deadline caused (audit, cancelledBy). */
export const SELLER_CANCEL_ACTOR: Actor = { uid: "system:seller", role: "ops", email: null };

/**
 * Request: {orderId, reason}. Before accepting, the seller can't fulfil
 * the order. Only their lines are dropped and refunded when the order has
 * others (orders/partial_cancel.ts, audit S5); an order with nothing else
 * in it is cancelled like an ops cancel (stock back, wallet / online
 * refund, customer told). Either way it counts against the seller
 * (sellerIssues → stats.cancelled, ranking). Lines aren't moved to another
 * seller.
 */
export const sellerRejectOrder = onCall({ secrets: PAYU_SECRETS }, async (request) => {
  // Already routed to this shop: never gated (amendment (b)).
  const me = await requireSeller(request, undefined, FINISHES_JOB);
  rateLimit("sellerRejectOrder", me.uid);
  const orderId = orderIdOf(request.data?.orderId);
  const reason = request.data?.reason;
  if (!(SELLER_REJECT_REASONS as readonly unknown[]).includes(reason)) throw new HttpsError("invalid-argument", "Pick a reason");
  const label = String(reason).replace(/_/g, " ");
  const guard = (d: Record<string, unknown>) => {
    const status = (d.sellerStatus ?? {}) as Record<string, string>;
    if (!(me.sellerId in status)) throw new HttpsError("permission-denied", "NOT_YOUR_ORDER");
    if (d.status === "cancelled") throw new HttpsError("failed-precondition", "ORDER_CANCELLED");
    if (status[me.sellerId] !== "pending") throw new HttpsError("failed-precondition", "ALREADY_ACCEPTED");
  };
  try {
    const dropped = await dropSellers({ ...SELLER_CANCEL_ACTOR, uid: `seller:${me.sellerId}` }, orderId, [me.sellerId], {
      reason: `Seller can't fulfil: ${label}`,
      statusLabel: "rejected",
      guard,
      issueBy: me.uid,
    });
    return { ok: true, partial: true, refund: dropped.refund };
  } catch (e) {
    if (!(e instanceof HttpsError && e.message === WHOLE_ORDER)) throw e;
  }
  const res = await updateOrderStatus(
    { ...SELLER_CANCEL_ACTOR, uid: `seller:${me.sellerId}` },
    { orderId, status: "cancelled", reason: `Seller can't fulfil: ${label}` },
    undefined,
    guard,
    () => ({
      [`sellerStatus.${me.sellerId}`]: "rejected",
      [`sellerIssues.${me.sellerId}`]: { note: `Rejected: ${label}`, at: FieldValue.serverTimestamp(), by: me.uid },
      sellersPending: false,
      sellerAcceptDeadline: null,
    }),
  );
  return { ok: true, partial: false, refund: res.refund ?? null };
});

/**
 * Design "Out of stock while packing B". Request: {orderId, lines:
 * [{productId, variantId}]}. After accepting, the shop finds some items
 * aren't on the shelf: those lines leave the order and the customer gets
 * their money back (partial_cancel.ts → dropSellers with lines; online →
 * PayU refund, COD → less to collect). The rest of the order goes on. If
 * nothing at all would be left, the whole order is cancelled and refunded.
 * Only before the rider has picked up.
 */
export const sellerItemsMissing = onCall({ secrets: PAYU_SECRETS }, async (request) => {
  const me = await requireSeller(request, undefined, FINISHES_JOB);
  rateLimit("sellerItemsMissing", me.uid);
  const orderId = orderIdOf(request.data?.orderId);
  const raw = Array.isArray(request.data?.lines) ? (request.data.lines as unknown[]).slice(0, 50) : [];
  const keys = new Set<string>();
  for (const l of raw) {
    const r = (l ?? {}) as Record<string, unknown>;
    if (typeof r.productId !== "string" || typeof r.variantId !== "string") continue;
    if (!/^[\w-]{1,128}$/.test(r.productId) || !/^[\w-]{1,128}$/.test(r.variantId)) continue;
    keys.add(lineKey({ productId: r.productId, variantId: r.variantId }));
  }
  if (!keys.size) throw new HttpsError("invalid-argument", "Pick the missing items");
  const guard = (d: Record<string, unknown>) => {
    const status = (d.sellerStatus ?? {}) as Record<string, string>;
    if (!(me.sellerId in status)) throw new HttpsError("permission-denied", "NOT_YOUR_ORDER");
    if (d.status === "cancelled") throw new HttpsError("failed-precondition", "ORDER_CANCELLED");
    if (status[me.sellerId] !== "accepted") throw new HttpsError("failed-precondition", "NOT_PACKING");
    const mine = ((d.items ?? []) as { sellerId?: string; productId: string; variantId: string }[]).filter(
      (i) => i.sellerId === me.sellerId,
    );
    if (![...keys].every((k) => mine.some((i) => lineKey(i) === k))) {
      throw new HttpsError("invalid-argument", "NOT_YOUR_ITEMS");
    }
  };
  const actor = { ...SELLER_CANCEL_ACTOR, uid: `seller:${me.sellerId}` };
  try {
    const dropped = await dropSellers(actor, orderId, [me.sellerId], {
      reason: "Out of stock at the shop",
      statusLabel: "rejected",
      guard,
      issueBy: me.uid,
      lines: keys,
    });
    return { ok: true, partial: true, valuePaise: dropped.valuePaise, refund: dropped.refund };
  } catch (e) {
    if (!(e instanceof HttpsError && e.message === WHOLE_ORDER)) throw e;
  }
  // Nothing would be left (or the order can't be split): cancel and refund it all.
  const items = (((await db.collection(ORDERS).doc(orderId).get()).get("items") ?? []) as { productId: string; variantId: string }[]);
  if (!items.every((i) => keys.has(lineKey(i)))) {
    // Splitting isn't possible for this order (e.g. a replacement): staff decide.
    throw new HttpsError("failed-precondition", "CALL_SUPPORT");
  }
  const res = await updateOrderStatus(
    actor,
    { orderId, status: "cancelled", reason: "Seller out of stock after accepting" },
    undefined,
    guard,
    () => ({
      [`sellerStatus.${me.sellerId}`]: "rejected",
      [`sellerIssues.${me.sellerId}`]: { note: "Out of stock after accepting", at: FieldValue.serverTimestamp(), by: me.uid },
      sellersPending: false,
      sellerAcceptDeadline: null,
    }),
  );
  return { ok: true, partial: false, refund: res.refund ?? null };
});

/**
 * Request: {orderId}. Packed and ready for the rider. When every stop of a
 * seller-only order is ready, the order becomes `packed` (the customer is
 * told, and dispatch set to "assign when packed" starts).
 */
export const sellerMarkReady = onCall(async (request) => {
  const me = await requireSeller(request, undefined, FINISHES_JOB);
  rateLimit("sellerMarkReady", me.uid);
  const ref = db.collection(ORDERS).doc(orderIdOf(request.data?.orderId));
  const res = await db.runTransaction(async (tx) => {
    const order = await tx.get(ref);
    const status = (order.get("sellerStatus") ?? {}) as Record<string, string>;
    if (!order.exists || !(me.sellerId in status)) throw new HttpsError("permission-denied", "NOT_YOUR_ORDER");
    if (order.get("status") === "cancelled") throw new HttpsError("failed-precondition", "ORDER_CANCELLED");
    if (status[me.sellerId] === "ready") return { ok: true, packed: false };
    if (status[me.sellerId] !== "accepted") throw new HttpsError("failed-precondition", "ACCEPT_FIRST");
    const pickups = (order.get("pickups") ?? {}) as Stops;
    const stops = myStops(pickups, me.sellerId);
    const after: Stops = { ...pickups };
    for (const s of stops) after[s] = { ...after[s], status: "ready" };
    const packNow = order.get("status") === "placed" && sellerOnlyOrderReady(after);
    tx.update(ref, {
      [`sellerStatus.${me.sellerId}`]: "ready",
      ...Object.fromEntries(stops.map((s) => [`pickups.${s}.status`, "ready"])),
      ...(packNow ? { status: "packed", packedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() } : {}),
    });
    if (packNow) event(tx, order, "packed", `seller:${me.sellerId}`);
    return { ok: true, packed: packNow };
  });
  logLifecycle("order.seller", { orderId: ref.id, sellerId: me.sellerId, step: "ready", packed: res.packed });
  return res;
});

/**
 * Request: {orderId, code}. The rider shows a 4-digit code at the shop;
 * the seller enters it, which proves the assigned rider was there and got
 * the items. Five wrong codes lock the stop (ops can still force it).
 */
export const storeConfirmPickup = onCall(async (request) => {
  const me = await requireSeller(request, undefined, FINISHES_JOB);
  rateLimit("storeConfirmPickup", me.uid);
  const code = typeof request.data?.code === "string" ? request.data.code.trim() : "";
  if (!/^\d{4}$/.test(code)) throw new HttpsError("invalid-argument", "WRONG_CODE");
  const ref = db.collection(ORDERS).doc(orderIdOf(request.data?.orderId));
  const outcome = await db.runTransaction(async (tx) => {
    const order = await tx.get(ref);
    if (!order.exists) throw new HttpsError("not-found", "Order not found");
    const data = order.data()!;
    if (data.status === "cancelled") throw new HttpsError("failed-precondition", "ORDER_CANCELLED");
    const pickups = (data.pickups ?? {}) as Stops;
    const storeId = myStops(pickups, me.sellerId).find((s) => !pickups[s]?.pickedAt);
    if (!storeId) throw new HttpsError("failed-precondition", "NOTHING_TO_HAND_OVER");
    const stop = pickups[storeId];
    if (stop.status !== "ready") throw new HttpsError("failed-precondition", "MARK_READY_FIRST");
    if (!data.riderId || !stop.reachedAt) throw new HttpsError("failed-precondition", "RIDER_NOT_HERE");
    const codeRef = ref.collection(PICKUP_CODES).doc(storeId);
    const codeSnap = await tx.get(codeRef);
    const attempts = (codeSnap.get("attempts") as number | undefined) ?? 0;
    if (attempts >= MAX_CODE_ATTEMPTS) throw new HttpsError("failed-precondition", "CODE_LOCKED");
    if (codeSnap.get("code") !== code) {
      tx.set(codeRef, { attempts: FieldValue.increment(1) }, { merge: true });
      return { wrong: true, left: MAX_CODE_ATTEMPTS - attempts - 1 };
    }
    const done = completePickup(tx, order, data, storeId, `seller:${me.sellerId}`);
    tx.update(ref, { [`pickups.${storeId}.handedOverBy`]: me.uid });
    return { wrong: false, ...done };
  });
  if (outcome.wrong) {
    throw new HttpsError("invalid-argument", outcome.left! > 0 ? "WRONG_CODE" : "CODE_LOCKED", { left: outcome.left });
  }
  return { ok: true };
});

/**
 * A shop may report an item problem only while packing: its own status is
 * accepted or ready and the order is still open. Pure, for the tests.
 */
export function reportIssueAllowed(order: Record<string, unknown>, sellerId: string): boolean {
  const mine = ((order.sellerStatus ?? {}) as Record<string, string>)[sellerId];
  if (mine !== "accepted" && mine !== "ready") return false;
  return order.status !== "cancelled" && order.status !== "delivered";
}

/**
 * Request: {orderId, note}. An accepted item turned out missing / damaged:
 * the seller can't cancel, so ops sees the issue on the Dispatch board and
 * substitutes or part-refunds (opsAlerts.sellerIssue). Only while packing
 * (NOT_PACKING otherwise), 5 a minute per login, and stats.itemIssues counts
 * once per order: the first report marks sellerIssues.{sellerId}.reported.
 */
export const sellerReportIssue = onCall(async (request) => {
  const me = await requireSeller(request, undefined, FINISHES_JOB);
  rateLimit("sellerReportIssue", me.uid);
  const note = typeof request.data?.note === "string" ? request.data.note.trim().slice(0, 300) : "";
  if (note.length < 3) throw new HttpsError("invalid-argument", "Say what's wrong");
  const ref = db.collection(ORDERS).doc(orderIdOf(request.data?.orderId));
  return db.runTransaction(async (tx) => {
    const order = await tx.get(ref);
    if (!order.exists || !(me.sellerId in ((order.get("sellerStatus") ?? {}) as object))) {
      throw new HttpsError("permission-denied", "NOT_YOUR_ORDER");
    }
    if (!reportIssueAllowed(order.data()!, me.sellerId)) throw new HttpsError("failed-precondition", "NOT_PACKING");
    const prev = ((order.get("sellerIssues") ?? {}) as Record<string, { reported?: unknown } | undefined>)[me.sellerId];
    const firstReport = prev?.reported !== true;
    tx.update(ref, {
      [`sellerIssues.${me.sellerId}`]: { note, at: FieldValue.serverTimestamp(), by: me.uid, reported: true },
      // Ops alert (admin Dispatch board). Not dispatch.state: that would stop
      // the rider assignment.
      "opsAlerts.sellerIssue": FieldValue.serverTimestamp(),
    });
    if (firstReport) {
      tx.set(db.collection(SELLERS).doc(me.sellerId), { stats: { itemIssues: FieldValue.increment(1) } }, { merge: true });
    }
    return { ok: true };
  });
});

/** Device tokens kept per login; older ones are forgotten (FCM multicast cap, M-10). */
export const MAX_DEVICES_PER_LOGIN = 10;

/**
 * The device docs to delete so only the newest `keep` remain. Sorted by
 * `at` in memory (no index); a doc without `at` counts as oldest. Pure.
 */
export function devicesToEvict<T extends { id: string; at: { toMillis(): number } | null | undefined }>(
  docs: readonly T[],
  keep = MAX_DEVICES_PER_LOGIN,
): T[] {
  if (docs.length <= keep) return [];
  const ms = (d: T) => d.at?.toMillis() ?? 0;
  return [...docs].sort((a, b) => ms(b) - ms(a) || a.id.localeCompare(b.id)).slice(keep);
}

/**
 * Request: {token, platform?, _vc?}. One doc per device, keyed by a hash of
 * the FCM token. `appVersionCode` (the build, from `_vc`) is the version
 * census for website releases (null from builds before Batch 6S).
 * Version-gated (audit R-2): a build below the minimum can't sign up for
 * new-order rings, so an outdated phone stops getting work once enforcement
 * is on. Not maintenance-gated: phones must still register during it.
 */
export const sellerRegisterDevice = onCall(async (request) => {
  const me = await requireSeller(request, undefined, FINISHES_JOB);
  await requireCurrentBuild(request, "seller");
  rateLimit("sellerRegisterDevice", me.uid);
  const token = typeof request.data?.token === "string" ? request.data.token.trim() : "";
  if (token.length < 20 || token.length > 4096) throw new HttpsError("invalid-argument", "Invalid token");
  const id = createHash("sha256").update(token).digest("hex").slice(0, 40);
  await db.collection(SELLERS).doc(me.sellerId).collection("devices").doc(id).set({
    token,
    uid: me.uid,
    platform: typeof request.data?.platform === "string" ? request.data.platform.slice(0, 20) : null,
    appVersionCode: versionCodeOf(request.data),
    at: FieldValue.serverTimestamp(),
  });
  // Keep the newest few devices of this login (reinstalls leave old tokens).
  const mine = await db.collection(SELLERS).doc(me.sellerId).collection("devices").where("uid", "==", me.uid).get();
  const evict = devicesToEvict(mine.docs.map((d) => ({ id: d.id, ref: d.ref, at: d.get("at") as Timestamp | null | undefined })));
  await Promise.all(evict.map((d) => d.ref.delete()));
  return { ok: true };
});

/** The customer as a seller sees them: first name and phone only. */
export interface SellerCustomer {
  firstName: string;
  phone: string | null;
}

/**
 * The customer is shown to a seller only while the seller is working on
 * the order (accepted or ready, not yet picked up, order not cancelled or
 * delivered) — never the address. Pure, for the tests.
 */
export function showsCustomer(order: Record<string, unknown>, sellerId: string): boolean {
  const mine = ((order.sellerStatus ?? {}) as Record<string, string>)[sellerId];
  if (mine !== "accepted" && mine !== "ready") return false;
  if (order.status === "cancelled" || order.status === "delivered") return false;
  const pickups = (order.pickups ?? {}) as Stops;
  return myStops(pickups, sellerId).some((s) => !pickups[s]?.pickedAt);
}

export function sellerCustomer(user: Record<string, unknown> | undefined): SellerCustomer | null {
  if (!user) return null;
  const full = typeof user.fullName === "string" ? user.fullName.trim() : "";
  const phone = typeof user.phone === "string" && user.phone.trim() ? user.phone.trim() : null;
  return { firstName: full.split(/\s+/)[0] || "Customer", phone };
}

/**
 * What a seller may see of an order: their own items, payout and stop,
 * the order's progress and the rider. The customer's first name and phone
 * are added by the trigger only while [showsCustomer]; never the address.
 * Payout per unit comes from `ops` (orders/{id}/private/ops, Batch 3) when
 * given, else from the order's items (older orders).
 */
export function sellerOrderView(
  order: Record<string, unknown>,
  sellerId: string,
  customer: SellerCustomer | null = null,
  ops: OpsData = null,
): Record<string, unknown> {
  const items = ((order.items ?? []) as Record<string, unknown>[])
    .filter((i) => i.sellerId === sellerId)
    .map((i): Record<string, unknown> & { payoutPaise: number } => ({ ...i, payoutPaise: lineAmounts(i, ops).payoutPaise }));
  const pickups = (order.pickups ?? {}) as Stops;
  const stops = myStops(pickups, sellerId);
  const stop = stops.length ? pickups[stops[0]] : null;
  return {
    status: order.status ?? null,
    sellerStatus: ((order.sellerStatus ?? {}) as Record<string, string>)[sellerId] ?? null,
    placedAt: order.placedAt ?? null,
    acceptBy: order.sellerAcceptDeadline ?? null,
    items: items.map((i) => ({
      productId: i.productId,
      variantId: i.variantId,
      name: i.name,
      unit: i.unit,
      image: i.image ?? null,
      quantity: i.quantity,
      payoutPaise: i.payoutPaise,
    })),
    payoutPaise: items.reduce((a, i) => a + i.payoutPaise * Number(i.quantity ?? 0), 0),
    stop: stop
      ? {
          storeId: stops[0],
          status: stop.status ?? null,
          riderAtStore: !!stop.reachedAt,
          pickedAt: stop.pickedAt ?? null,
        }
      : null,
    riderName: order.riderName ?? null,
    riderPhone: order.riderPhone ?? null,
    late: !!((order.sellerLate ?? {}) as Record<string, unknown>)[sellerId],
    paymentMethod: order.paymentMethod ?? null,
    customer: customer && showsCustomer(order, sellerId) ? customer : null,
  };
}

/**
 * This shop's part of the order stopped waiting (accepted on some phone,
 * rejected, expired, dropped) while the order itself isn't cancelled (that
 * sends "cancelled"). Its other phones must stop ringing. Pure.
 */
export function leftPending(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  sellerId: string,
): boolean {
  if (!before || !after) return false;
  const was = ((before.sellerStatus ?? {}) as Record<string, string>)[sellerId];
  const now = ((after.sellerStatus ?? {}) as Record<string, string>)[sellerId];
  return was === "pending" && now !== "pending" && after.status !== "cancelled";
}

/**
 * Keeps sellers/{id}/orders/{orderId} in step with the order and tells the
 * seller about new and cancelled orders (and stops the ring when the order
 * no longer waits for them).
 */
export const onOrderForSellers = onDocumentWritten(`${ORDERS}/{orderId}`, async (e) => {
  const before = e.data?.before?.data();
  const after = e.data?.after?.data();
  const ids = new Set<string>([
    ...((after?.sellerIds ?? []) as string[]),
    ...((before?.sellerIds ?? []) as string[]),
  ]);
  if (!ids.size) return;
  const orderId = e.params.orderId;
  const deadline = after?.sellerAcceptDeadline as Timestamp | null | undefined;
  if (!before && after?.sellersPending === true && deadline) {
    await enqueueSafely(
      ACCEPT_TASK,
      { orderId },
      { id: taskId("seller-accept", orderId), scheduleTime: new Date(deadline.toMillis() + 2_000) },
    );
  }
  // Read the customer once, and only if some seller is working on the order.
  let customer: SellerCustomer | null = null;
  const userId = typeof after?.userId === "string" ? after.userId : null;
  if (after && userId && [...ids].some((id) => showsCustomer(after, id))) {
    customer = sellerCustomer((await db.collection("users").doc(userId).get()).data());
  }
  await projectSellerOrders(orderId, [...ids], before, after, customer);
  if (!after) return;
  await Promise.all(
    [...ids].map(async (sellerId) => {
      const acceptsHere = (((after.sellerStatus ?? {}) as Record<string, string>)[sellerId] ?? null) != null;
      if (!before && acceptsHere) await notifySeller(sellerId, orderId, "new_order");
      if (before?.status !== "cancelled" && after.status === "cancelled" && acceptsHere) {
        await notifySeller(sellerId, orderId, "cancelled");
      }
      if (leftPending(before, after, sellerId)) await stopSellerRing(sellerId, orderId);
    }),
  );
});

/** The money fields of a seller's view (items carry payout per unit). */
const MONEY_FIELDS = ["items", "payoutPaise"] as const;

const withoutMoney = (v: Record<string, unknown>) => {
  const out = { ...v };
  for (const k of MONEY_FIELDS) delete out[k];
  return out;
};

/**
 * Writes sellers/{id}/orders/{orderId} for each of `sellerIds`. The payout
 * (orders/{id}/private/ops) is read only when the order is created or its
 * `items` change, and then the whole view is set; any other write merges
 * only what changed without the items / payout, so it can't wipe them.
 */
export async function projectSellerOrders(
  orderId: string,
  sellerIds: string[],
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  customer: SellerCustomer | null,
): Promise<void> {
  const refOf = (sellerId: string) => db.collection(SELLERS).doc(sellerId).collection("orders").doc(orderId);
  if (!after) {
    await Promise.all(sellerIds.map((id) => refOf(id).delete()));
    return;
  }
  const itemsChanged = !before || JSON.stringify(before.items ?? null) !== JSON.stringify(after.items ?? null);
  const ops = itemsChanged ? (await opsRef(orderId).get()).data() : undefined;
  await Promise.all(
    sellerIds.map(async (sellerId) => {
      const ref = refOf(sellerId);
      if (itemsChanged) {
        const view = sellerOrderView(after, sellerId, customer, ops);
        const prev = before ? sellerOrderView(before, sellerId, customer, ops) : null;
        if (JSON.stringify(view) !== JSON.stringify(prev)) {
          await ref.set({ ...view, updatedAt: FieldValue.serverTimestamp() });
        }
        return;
      }
      const view = withoutMoney(sellerOrderView(after, sellerId, customer));
      const prev = withoutMoney(sellerOrderView(before!, sellerId, customer));
      if (JSON.stringify(view) !== JSON.stringify(prev)) {
        await ref.set({ ...view, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
    }),
  );
}

const ACCEPT_TASK = "checkSellerAccept";

/**
 * The accept deadline passed: sellers still "pending" get an ops alert
 * (opsAlerts.sellerLate), their app rings again, and it counts as a late
 * accept (ranking: reliability). Does nothing if they all accepted, the
 * order was cancelled, or this already ran (at-least-once tasks).
 */
export async function escalateLate(orderId: string): Promise<string[]> {
  const ref = db.collection(ORDERS).doc(orderId);
  const late = await db.runTransaction(async (tx) => {
    const order = await tx.get(ref);
    if (!order.exists || order.get("sellersPending") !== true) return [];
    const deadline = order.get("sellerAcceptDeadline") as Timestamp | null | undefined;
    if (!deadline || deadline.toMillis() > Date.now() + 5_000) return [];
    if (order.get("status") === "cancelled") {
      tx.update(ref, { sellerAcceptDeadline: null, sellersPending: false });
      return [];
    }
    const status = (order.get("sellerStatus") ?? {}) as Record<string, string>;
    const pending = Object.entries(status).filter(([, s]) => s === "pending").map(([id]) => id);
    tx.update(ref, {
      sellerAcceptDeadline: null,
      ...Object.fromEntries(pending.map((id) => [`sellerLate.${id}`, true])),
      ...(pending.length ? { "opsAlerts.sellerLate": FieldValue.serverTimestamp() } : { sellersPending: false }),
    });
    for (const id of pending) {
      tx.set(db.collection(SELLERS).doc(id), { stats: { lateAccepts: FieldValue.increment(1) } }, { merge: true });
    }
    return pending;
  });
  await Promise.all(late.map((id) => notifySeller(id, orderId, "escalate")));
  return late;
}

/** Queued at placement for the order's accept deadline (onOrderForSellers). */
export const checkSellerAccept = onTaskDispatched<{ orderId: string }>(
  { retryConfig: { maxAttempts: 5, minBackoffSeconds: 15 }, rateLimits: { maxConcurrentDispatches: 10 } },
  async (req) => {
    const orderId = req.data?.orderId;
    if (typeof orderId === "string" && /^[\w-]{1,64}$/.test(orderId)) await escalateLate(orderId);
  },
);

/**
 * Safety net, not the timer (checkSellerAccept is): deadlines whose task
 * never ran, e.g. Cloud Tasks was briefly unavailable at placement. Also,
 * when config/marketplace.autoCancelLateMinutes is set, cancels (and
 * refunds) orders a seller still hasn't accepted that long after the
 * alert, so the customer isn't left waiting.
 */
export const escalateLateSellers = onSchedule(
  { schedule: "every 5 minutes", timeZone: "Asia/Kolkata", secrets: PAYU_SECRETS },
  async () => {
    const due = await db
      .collection(ORDERS)
      .where("sellersPending", "==", true)
      .where("sellerAcceptDeadline", "<=", Timestamp.fromMillis(Date.now() - 60_000))
      .limit(100)
      .get();
    for (const o of due.docs) await escalateLate(o.id);
    await cancelLateOrders();
  },
);

/** True when an order a seller is late on should now be cancelled. */
export function lateCancelDue(alertedAtMs: number | null, autoCancelMinutes: number, nowMs: number): boolean {
  return autoCancelMinutes > 0 && alertedAtMs != null && nowMs - alertedAtMs >= autoCancelMinutes * 60_000;
}

async function cancelLateOrders(nowMs = Date.now()): Promise<void> {
  const cfg = marketplaceConfigFrom((await db.doc(MARKETPLACE_CONFIG_DOC).get()).data());
  if (cfg.autoCancelLateMinutes <= 0) return;
  const late = await db
    .collection(ORDERS)
    .where("sellersPending", "==", true)
    .where("opsAlerts.sellerLate", "<=", Timestamp.fromMillis(nowMs - cfg.autoCancelLateMinutes * 60_000))
    .limit(50)
    .get();
  for (const o of late.docs) {
    // Only the late sellers' lines go when the order has others (audit S5).
    const lateGuard = (d: Record<string, unknown>) => {
      const alerted = (d.opsAlerts as { sellerLate?: Timestamp } | undefined)?.sellerLate?.toMillis() ?? null;
      if (d.status !== "placed" || d.sellersPending !== true || !lateCancelDue(alerted, cfg.autoCancelLateMinutes, Date.now())) {
        throw new HttpsError("failed-precondition", "NOT_LATE");
      }
    };
    const status = (o.get("sellerStatus") ?? {}) as Record<string, string>;
    const pendingNow = Object.keys(status).filter((id) => status[id] === "pending");
    if (pendingNow.length) {
      try {
        await dropSellers(SELLER_CANCEL_ACTOR, o.id, pendingNow, {
          reason: "Seller didn't accept in time",
          statusLabel: "expired",
          issueBy: "system",
          guard: (d) => {
            lateGuard(d);
            const s = (d.sellerStatus ?? {}) as Record<string, string>;
            const p = Object.keys(s).filter((id) => s[id] === "pending");
            // Someone accepted meanwhile: decide again next run.
            if (p.length !== pendingNow.length || p.some((id) => !pendingNow.includes(id))) {
              throw new HttpsError("failed-precondition", "NOT_LATE");
            }
          },
        });
        continue;
      } catch (e) {
        if (e instanceof HttpsError && e.message === "NOT_LATE") continue;
        if (!(e instanceof HttpsError && e.message === WHOLE_ORDER)) {
          logger.warn("late seller drop failed", { orderId: o.id, e });
          continue;
        }
      }
    }
    try {
      await updateOrderStatus(
        SELLER_CANCEL_ACTOR,
        { orderId: o.id, status: "cancelled", reason: "Seller didn't accept in time" },
        undefined,
        lateGuard,
        (d) => {
          const status = (d.sellerStatus ?? {}) as Record<string, string>;
          const pending = Object.keys(status).filter((id) => status[id] === "pending");
          return {
            sellersPending: false,
            ...Object.fromEntries(pending.map((id) => [`sellerStatus.${id}`, "expired"])),
            ...Object.fromEntries(
              pending.map((id) => [`sellerIssues.${id}`, { note: "Didn't accept in time", at: FieldValue.serverTimestamp(), by: "system" }]),
            ),
          };
        },
      );
    } catch (e) {
      if (!(e instanceof HttpsError && e.message === "NOT_LATE")) logger.warn("late seller cancel failed", { orderId: o.id, e });
    }
  }
}

/**
 * Admin → Dispatch: ops marks a stop collected when the code can't be used
 * (locked after wrong tries, seller's phone dead). Needs a reason; audited.
 * Request: {orderId, storeId, reason}.
 */
export const adminForcePickup = onCall(async (request) => {
  const actor = requireRole(request, ["ops"]);
  const reason = typeof request.data?.reason === "string" ? request.data.reason.trim().slice(0, 300) : "";
  if (reason.length < 3) throw new HttpsError("invalid-argument", "Give a reason");
  const storeId = typeof request.data?.storeId === "string" ? request.data.storeId : "";
  const ref = db.collection(ORDERS).doc(orderIdOf(request.data?.orderId));
  return db.runTransaction(async (tx) => {
    const order = await tx.get(ref);
    if (!order.exists) throw new HttpsError("not-found", "Order not found");
    const data = order.data()!;
    const stop = ((data.pickups ?? {}) as Stops)[storeId];
    if (!stop) throw new HttpsError("invalid-argument", "Invalid store");
    if (stop.pickedAt) return { ok: true, already: true };
    if (!data.riderId) throw new HttpsError("failed-precondition", "Assign a rider first");
    if (["cancelled", "delivered"].includes(data.status as string)) throw new HttpsError("failed-precondition", "Order is closed");
    const done = completePickup(tx, order, data, storeId, actor.uid);
    tx.update(ref, { [`pickups.${storeId}.forcedBy`]: { uid: actor.uid, reason } });
    writeAudit(actor, { action: "order.forcePickup", target: ref.path, after: { storeId, reason } }, tx);
    return { ok: true, ...done };
  });
});
