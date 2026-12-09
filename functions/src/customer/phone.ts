import { FieldValue } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/https";
import { logger } from "firebase-functions";
import { OPEN_ORDER_STATUSES } from "../account";
import { requireAccount } from "../shared/callable";
import { hasContactPhone } from "../shared/account_checks";
import { db } from "../shared/firebase";
import { ORDER_ISSUES } from "../wallet/model";

/**
 * Why the customer can't change their mobile number right now, or null.
 * Riders and shops call the number on an order until it's delivered, a
 * paid order may still be created from an open PayU payment, and a rider
 * collecting a return calls it too.
 */
export function phoneChangeBlocker(input: {
  orderStatuses: string[];
  intentStatuses: string[];
  issueStatuses: string[];
}): string | null {
  if (input.orderStatuses.some((s) => OPEN_ORDER_STATUSES.includes(s))) return "ACTIVE_ORDERS";
  if (input.intentStatuses.includes("created")) return "ACTIVE_ORDERS";
  if (input.issueStatuses.includes("returning")) return "ACTIVE_ORDERS";
  return null;
}

/** "+91 98765-43210" → "+919876543210"; null when it isn't a number. */
export function normalisePhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const phone = raw.trim().replace(/[\s-]/g, "");
  return hasContactPhone(phone) ? phone : null;
}

/**
 * The customer changes their own mobile number (Edit profile). The rules
 * keep `users/{uid}.phone` write-once from the app, so the change goes
 * through here, refused with ACTIVE_ORDERS while an order is on its way.
 * Request: {phone}. Response: {ok, phone}.
 */
export const updateMyPhone = onCall(async (request) => {
  const uid = requireAccount(request);
  const phone = normalisePhone(request.data?.phone);
  if (!phone) throw new HttpsError("invalid-argument", "INVALID_PHONE");

  const [orders, intents, issues] = await Promise.all([
    db.collection("orders").where("userId", "==", uid).where("status", "in", OPEN_ORDER_STATUSES).limit(1).get(),
    db.collection("paymentIntents").where("userId", "==", uid).where("status", "==", "created").limit(1).get(),
    db.collection(ORDER_ISSUES).where("userId", "==", uid).where("status", "==", "returning").limit(1).get(),
  ]);
  const blocker = phoneChangeBlocker({
    orderStatuses: orders.docs.map((d) => d.get("status") as string),
    intentStatuses: intents.docs.map((d) => d.get("status") as string),
    issueStatuses: issues.docs.map((d) => d.get("status") as string),
  });
  if (blocker) throw new HttpsError("failed-precondition", blocker);

  await db.collection("users").doc(uid).set(
    { phone, phoneChangedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() },
    { merge: true },
  );
  logger.info("customer phone changed", { uid });
  return { ok: true, phone };
});
