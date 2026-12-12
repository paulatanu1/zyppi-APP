import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { addToInbox } from "../notifications/inbox";
import { pushToDevices, tokensOf } from "../notifications/tokens";
import { HttpsError, onCall } from "firebase-functions/https";
import { writeAudit } from "../shared/audit";
import { requireString } from "../shared/callable";
import { auth, db } from "../shared/firebase";
import { hasContactPhone } from "../shared/account_checks";
import { type Actor, requireRole } from "../shared/roles";
import { OPEN_ORDER_STATUSES } from "../account";
import { COD } from "../orders/quote";

/**
 * Customers module. Profiles, addresses and orders are read by the admin
 * straight from Firestore (rules: isAdmin); these callables cover what it
 * can't do itself: Auth details, blocking, and a one-off push.
 */

export const BLOCKED_MESSAGE = "ACCOUNT_BLOCKED";

/** Throws when the customer is blocked from ordering (entry points only). */
export async function assertNotBlocked(uid: string): Promise<void> {
  const user = await db.collection("users").doc(uid).get();
  if (user.get("blocked") === true) throw new HttpsError("failed-precondition", BLOCKED_MESSAGE);
}

// ------------------------------------------------- cash-on-delivery limits

/** Open cash-on-delivery orders one customer may have (audit C-4); other methods don't count. */
export const MAX_OPEN_COD_ORDERS = 2;
export const TOO_MANY_OPEN_ORDERS = "TOO_MANY_OPEN_ORDERS";
/** Failed deliveries in FAILED_DELIVERY_WINDOW_MS that turn cash on delivery off. */
export const COD_FAILED_DELIVERY_LIMIT = 2;
export const FAILED_DELIVERY_WINDOW_MS = 30 * 86_400_000;
export const COD_UNAVAILABLE = "COD_UNAVAILABLE";
/** Open orders read for the cap (all methods; only cash ones are counted). */
const OPEN_ORDERS_READ = 10;
/** "Can't deliver" reasons that are the customer's doing; only these count. */
export const CUSTOMER_FAULT_REASONS: readonly string[] = ["customer_unreachable", "customer_refused", "wrong_address"];
/** Failed-delivery times kept on the user (only the window matters). */
const MAX_FAILED_DELIVERIES_KEPT = 10;

const millisOf = (v: unknown): number | null => {
  const t = v as { toMillis?: () => number } | null | undefined;
  return typeof t?.toMillis === "function" ? t.toMillis() : null;
};

/**
 * Times (ms, oldest first) of failed deliveries in the window, from
 * users/{uid}.failedDeliveries (Timestamps; written only by the server,
 * riderReturnedToStore).
 */
export function recentFailedDeliveries(raw: unknown, nowMs: number): number[] {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map(millisOf)
    .filter((t): t is number => t !== null && nowMs - t < FAILED_DELIVERY_WINDOW_MS && t <= nowMs + 60_000)
    .sort((a, b) => a - b);
}

/** failedDeliveries after one more at `nowMs` (older than the window dropped). */
export function withFailedDelivery(raw: unknown, nowMs: number): number[] {
  return [...recentFailedDeliveries(raw, nowMs), nowMs].slice(-MAX_FAILED_DELIVERIES_KEPT);
}

/** Why this customer can't pay cash on delivery now, or null. */
export function codBlocker(input: { openOrders: number; failedDeliveries: unknown; nowMs: number }): string | null {
  if (recentFailedDeliveries(input.failedDeliveries, input.nowMs).length >= COD_FAILED_DELIVERY_LIMIT) {
    return COD_UNAVAILABLE;
  }
  if (input.openOrders >= MAX_OPEN_COD_ORDERS) return TOO_MANY_OPEN_ORDERS;
  return null;
}

/**
 * Throws COD_UNAVAILABLE / TOO_MANY_OPEN_ORDERS when a new cash order
 * would be one too many (placeOrder, before its transaction). Wallet and
 * replacement orders aren't checked.
 */
export async function assertCodAllowed(uid: string, nowMs = Date.now()): Promise<void> {
  const [user, open] = await Promise.all([
    db.collection("users").doc(uid).get(),
    db
      .collection("orders")
      .where("userId", "==", uid)
      .where("status", "in", OPEN_ORDER_STATUSES)
      .limit(OPEN_ORDERS_READ)
      .get(),
  ]);
  // Same check as the rider's cash step (dispatch/delivery.ts riderDeliver).
  const openCod = open.docs.filter((d) => (d.get("payment") as { method?: string } | undefined)?.method === COD).length;
  const blocker = codBlocker({ openOrders: openCod, failedDeliveries: user.get("failedDeliveries"), nowMs });
  if (blocker) throw new HttpsError("failed-precondition", blocker);
}

/** Counts a failed delivery against the customer (after riderReturnedToStore cancelled the order). */
export async function recordFailedDelivery(uid: string, nowMs = Date.now()): Promise<void> {
  const ref = db.collection("users").doc(uid);
  await db.runTransaction(async (tx) => {
    const user = await tx.get(ref);
    if (!user.exists) return; // account deleted meanwhile: nothing to count against
    const times = withFailedDelivery(user.get("failedDeliveries"), nowMs);
    tx.update(ref, { failedDeliveries: times.map((t) => Timestamp.fromMillis(t)) });
  });
}

/** Auth-only facts about a customer (email and sign-in methods live in Auth). */
export async function customerAuth(uid: string) {
  try {
    const u = await auth.getUser(uid);
    return {
      exists: true,
      email: u.email ?? null,
      phone: u.phoneNumber ?? null,
      providers: u.providerData.map((p) => p.providerId),
      anonymous: u.providerData.length === 0,
      disabled: u.disabled,
      createdAt: u.metadata.creationTime ? new Date(u.metadata.creationTime).toISOString() : null,
      lastSignInAt: u.metadata.lastSignInTime ? new Date(u.metadata.lastSignInTime).toISOString() : null,
    };
  } catch (e) {
    if ((e as { code?: string }).code === "auth/user-not-found") return { exists: false };
    throw e;
  }
}

export async function setBlocked(actor: Actor, uidRaw: unknown, blockedRaw: unknown, reasonRaw: unknown) {
  const uid = requireString(uidRaw, "uid");
  if (typeof blockedRaw !== "boolean") throw new HttpsError("invalid-argument", "Invalid blocked");
  const reason = typeof reasonRaw === "string" ? reasonRaw.trim().slice(0, 300) : "";
  if (blockedRaw && reason.length < 3) throw new HttpsError("invalid-argument", "Give a reason for blocking");
  const ref = db.collection("users").doc(uid);
  await db.runTransaction(async (tx) => {
    const user = await tx.get(ref);
    if (!user.exists) throw new HttpsError("not-found", "Customer not found");
    const after = blockedRaw
      ? { blocked: true, blockedReason: reason, blockedBy: actor.uid, blockedAt: FieldValue.serverTimestamp() }
      : { blocked: false, blockedReason: null, blockedBy: actor.uid, blockedAt: null };
    tx.update(ref, after);
    writeAudit(
      actor,
      {
        action: blockedRaw ? "customer.block" : "customer.unblock",
        target: `users/${uid}`,
        before: { blocked: user.get("blocked") === true },
        after: { blocked: blockedRaw, reason },
      },
      tx,
    );
  });
  return { ok: true };
}

export async function pushCustomer(actor: Actor, raw: Record<string, unknown>) {
  const uid = requireString(raw.uid, "uid");
  const title = requireString(raw.title, "title").trim().slice(0, 65);
  const body = requireString(raw.body, "body").trim().slice(0, 240);
  const user = await db.collection("users").doc(uid).get();
  if (!tokensOf(user.data()).length) {
    throw new HttpsError("failed-precondition", "This customer has no device registered for notifications");
  }
  const sent = await pushToDevices(user.ref, user.data(), { notification: { title, body }, android: { priority: "high" } });
  if (!sent) throw new HttpsError("failed-precondition", "Their device is no longer registered");
  await addToInbox(uid, { kind: "account", title, body, data: {} });
  await writeAudit(actor, { action: "customer.push", target: `users/${uid}`, after: { title, body } });
  return { ok: true };
}

/** Request: {uid}. Response: Auth details (see customerAuth). */
export const adminGetCustomerAuth = onCall(async (request) => {
  requireRole(request, ["ops", "support"]);
  return customerAuth(requireString(request.data?.uid, "uid"));
});

/** Request: {uid, blocked, reason?}. Blocked customers can't place new orders. */
export const adminSetCustomerBlocked = onCall(async (request) =>
  setBlocked(requireRole(request, ["ops"]), request.data?.uid, request.data?.blocked, request.data?.reason),
);

/** Request: {uid, title, body}. A one-off push to one customer's phone. */
export const adminPushCustomer = onCall(async (request) =>
  pushCustomer(requireRole(request, ["ops", "support"]), (request.data ?? {}) as Record<string, unknown>),
);

/**
 * Support changes a customer's phone (the app sets it only once:
 * firestore.rules users/{uid}, audit SEC-A03). Needs a reason; audited.
 * Request: {uid, phone, reason}.
 */
export async function setCustomerPhone(actor: Actor, input: { uid?: unknown; phone?: unknown; reason?: unknown }) {
  const uid = requireString(input.uid, "uid");
  const phone = typeof input.phone === "string" ? input.phone.trim().replace(/[\s-]/g, "") : "";
  if (!hasContactPhone(phone)) throw new HttpsError("invalid-argument", "Enter a valid phone number");
  const reason = typeof input.reason === "string" ? input.reason.trim().slice(0, 300) : "";
  if (reason.length < 3) throw new HttpsError("invalid-argument", "Give a reason");
  const ref = db.collection("users").doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Customer not found");
    const before = (snap.get("phone") as string | undefined) ?? null;
    tx.update(ref, { phone, updatedAt: FieldValue.serverTimestamp() });
    writeAudit(actor, { action: "customer.phone", target: ref.path, before: { phone: before }, after: { phone, reason } }, tx);
  });
  return { ok: true };
}

export const adminSetCustomerPhone = onCall(async (request) =>
  setCustomerPhone(requireRole(request, ["ops", "support"]), (request.data ?? {}) as Record<string, unknown>),
);
