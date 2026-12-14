import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { onDocumentCreated, onDocumentUpdated, onDocumentWritten } from "firebase-functions/firestore";
import { HttpsError, onCall } from "firebase-functions/https";
import { onSchedule } from "firebase-functions/scheduler";
import { nextRating } from "../marketplace/ratings";
import { addToInbox } from "../notifications/inbox";
import { pushToDevices } from "../notifications/tokens";
import { requireUid } from "../shared/callable";
import { db } from "../shared/firebase";
import { rateLimit } from "../shared/rate_limit";
import { COUPONS, discountFor, parseCoupon } from "../coupons/model";
import {
  AREA_WAITLIST,
  PRODUCT_PAIRS,
  PUBLIC_STORES,
  STOCK_ALERTS,
  TRACKING_LINKS,
  backInStock,
  boughtTogether,
  parseComment,
  parseStars,
  publicStoreFrom,
} from "./model";

/** Copies the customer-safe fields of stores/{id} to publicStores/{id}. */
export const onStoreWrittenPublic = onDocumentWritten("stores/{storeId}", async (event) => {
  const ref = db.collection(PUBLIC_STORES).doc(event.params.storeId);
  const pub = publicStoreFrom(event.data?.after?.data());
  if (!pub) {
    await ref.delete();
    return;
  }
  // Merge: keeps rating and lastRestockAt, which other functions own.
  await ref.set({ ...pub, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
});

/** "Fresh stock arrived at 7 AM": the last restock time per store. */
export const onRestockRecorded = onDocumentCreated("inventoryMovements/{id}", async (event) => {
  const m = event.data?.data();
  if (!m || m.reason !== "restock" || !(typeof m.delta === "number" && m.delta > 0)) return;
  if (typeof m.storeId !== "string" || !m.storeId) return;
  const ref = db.collection(PUBLIC_STORES).doc(m.storeId);
  const at = m.at instanceof Timestamp ? m.at : Timestamp.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    // Only a store that is public, and only forward in time.
    if (!snap.exists) return;
    const last = snap.get("lastRestockAt") as Timestamp | undefined;
    if (last && last.toMillis() >= at.toMillis()) return;
    tx.update(ref, { lastRestockAt: at });
  });
});

/**
 * Request: {orderId, stars: 1–5, comment?}. The customer rates a delivered
 * order once. The stars also feed each store that packed it
 * (publicStores/{id}.rating), shown on Home's "Your store" card.
 */
export const rateOrder = onCall(async (request) => {
  const uid = requireUid(request);
  rateLimit("rateOrder", uid);
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId : "";
  const stars = parseStars(request.data?.stars);
  if (!/^[\w-]{1,64}$/.test(orderId) || stars == null) {
    throw new HttpsError("invalid-argument", "Invalid rating");
  }
  const comment = parseComment(request.data?.comment);
  const orderRef = db.collection("orders").doc(orderId);
  await db.runTransaction(async (tx) => {
    const order = await tx.get(orderRef);
    if (!order.exists || order.get("userId") !== uid) throw new HttpsError("not-found", "Order not found");
    if (order.get("status") !== "delivered") throw new HttpsError("failed-precondition", "Not delivered yet");
    if (order.get("rating") != null) throw new HttpsError("already-exists", "Already rated");
    const storeIds = [
      ...new Set(
        ((order.get("allocations") as { storeId?: unknown }[] | undefined) ?? [])
          .map((a) => a.storeId)
          .filter((s): s is string => typeof s === "string" && !!s),
      ),
    ].slice(0, 10);
    const stores = await Promise.all(storeIds.map((id) => tx.get(db.collection(PUBLIC_STORES).doc(id))));
    stores.forEach((s) => {
      if (!s.exists) return;
      const r = (s.get("rating") ?? {}) as { sum?: number; count?: number };
      tx.update(s.ref, { rating: nextRating(r.sum ?? 0, r.count ?? 0, stars) });
    });
    tx.update(orderRef, { rating: { stars, comment, at: FieldValue.serverTimestamp() } });
  });
  return { ok: true };
});

/**
 * Coupons the cart may suggest: active, started, not expired, under their
 * usage limit, open to the area, and not first-order-only coupons for
 * people who have ordered. Request: {serviceAreaId?, itemTotalPaise?}.
 * Each comes with what it would save on [itemTotalPaise] now.
 */
export const listCoupons = onCall(async (request) => {
  const uid = requireUid(request);
  rateLimit("listCoupons", uid);
  const area = typeof request.data?.serviceAreaId === "string" ? request.data.serviceAreaId : null;
  const itemTotal = Number.isInteger(request.data?.itemTotalPaise) ? (request.data.itemTotalPaise as number) : 0;
  const now = Date.now();
  const [snap, user] = await Promise.all([
    db.collection(COUPONS).where("isActive", "==", true).limit(50).get(),
    db.collection("users").doc(uid).get(),
  ]);
  const hasPastOrder = ((user.get("orderCount") as number | undefined) ?? 0) > 0;
  const coupons = snap.docs
    .map((d) => parseCoupon(d.id, d.data()))
    .filter(
      (c) =>
        (c.startAtMs == null || c.startAtMs <= now) &&
        (c.expiresAtMs == null || c.expiresAtMs > now) &&
        (c.usageLimit == null || c.usedCount < c.usageLimit) &&
        (!c.serviceAreaIds.length || (area != null && c.serviceAreaIds.includes(area))) &&
        !(c.firstOrderOnly && hasPastOrder),
    )
    .map((c) => ({
      code: c.code,
      description: c.description,
      minOrderPaise: c.minOrderPaise,
      savesPaise: itemTotal >= c.minOrderPaise ? discountFor(c, itemTotal) : 0,
    }))
    .sort((a, b) => b.savesPaise - a.savesPaise || a.minOrderPaise - b.minOrderPaise)
    .slice(0, 10);
  return { coupons };
});

/**
 * "Notify me when Zyppi opens here": one entry per customer (the latest
 * place they asked from). Request: {lat, lng, label?}.
 */
export const joinAreaWaitlist = onCall(async (request) => {
  const uid = requireUid(request);
  rateLimit("joinAreaWaitlist", uid);
  const lat = request.data?.lat, lng = request.data?.lng;
  if (typeof lat !== "number" || typeof lng !== "number" || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new HttpsError("invalid-argument", "Invalid location");
  }
  const label = parseComment(request.data?.label, 120);
  await db.collection(AREA_WAITLIST).doc(uid).set({
    uid,
    lat: Math.round(lat * 1e4) / 1e4,
    lng: Math.round(lng * 1e4) / 1e4,
    label,
    at: FieldValue.serverTimestamp(),
  });
  return { ok: true };
});

/**
 * "Back in stock": when a product's best offer in an area turns in stock
 * again, every customer who asked is told once (push + notification list,
 * unless they switched back-in-stock alerts off) and their alert removed.
 */
export const onProductBackInStock = onDocumentUpdated("products/{productId}", async (event) => {
  const flips = backInStock(event.data?.before.get("areaBest"), event.data?.after.get("areaBest"));
  if (!flips.length) return;
  const productId = event.params.productId;
  const name = (event.data?.after.get("name") as string | undefined) ?? "An item you wanted";
  for (const { areaId, variantId } of flips) {
    const alerts = await db
      .collection(STOCK_ALERTS)
      .where("productId", "==", productId)
      .where("variantId", "==", variantId)
      .where("areaId", "==", areaId)
      .limit(500)
      .get();
    for (const alert of alerts.docs) {
      const userId = alert.get("uid") as string;
      try {
        const copy = { title: "Back in stock", body: `${name} is back. Get it before it's gone.` };
        const data = { productId };
        await addToInbox(userId, { kind: "offer", ...copy, data }, `stock_${productId}_${variantId}`);
        const profile = await db.collection("users").doc(userId).get();
        if (profile.get("notifyBackInStock") !== false) {
          await pushToDevices(profile.ref, profile.data(), { notification: copy, data });
        }
      } catch (e) {
        logger.warn("Back-in-stock alert failed", { userId, productId, error: String(e) });
      }
      await alert.ref.delete();
    }
  }
});

/** The pair lists that differ from what productPairs holds (order matters: it's the ranking). */
export function changedPairs(pairs: Map<string, string[]>, before: Map<string, unknown>): [string, string[]][] {
  return [...pairs].filter(([id, ids]) => {
    const old = before.get(id);
    return !Array.isArray(old) || old.length !== ids.length || old.some((x, i) => x !== ids[i]);
  });
}

/** Orders read per nightly run (newest first). */
const PAIRS_ORDER_SCAN = 3000;

/**
 * Nightly: "often bought together" from the last 60 days of delivered
 * orders, into productPairs/{productId} (public, read by the app).
 */
export const computeProductPairs = onSchedule(
  { schedule: "every day 03:30", timeZone: "Asia/Kolkata", timeoutSeconds: 540, memory: "512MiB" },
  async () => {
    const since = Timestamp.fromMillis(Date.now() - 60 * 24 * 3600_000);
    const snap = await db
      .collection("orders")
      .where("placedAt", ">=", since)
      .orderBy("placedAt", "desc")
      .limit(PAIRS_ORDER_SCAN)
      .select("status", "items")
      .get();
    const baskets = snap.docs
      .filter((d) => d.get("status") === "delivered")
      .map((d) => ((d.get("items") as { productId?: unknown }[] | undefined) ?? []).map((i) => String(i.productId ?? "")).filter(Boolean));
    const pairs = boughtTogether(baskets);
    // Most lists are the same as last night: read them (a third of a
    // write's price) and rewrite only the ones that changed (B7-9, F13).
    const existing = await db.collection(PRODUCT_PAIRS).select("ids").get();
    const before = new Map(existing.docs.map((d) => [d.id, d.get("ids")]));
    const changed = changedPairs(pairs, before);
    const writer = db.bulkWriter();
    for (const [productId, ids] of changed) {
      writer.set(db.collection(PRODUCT_PAIRS).doc(productId), { ids, updatedAt: FieldValue.serverTimestamp() });
    }
    await writer.close();
    logger.info("Product pairs", { orders: snap.size, products: pairs.size, written: changed.length });
  },
);

/** Used by account deletion: the customer's alerts and waitlist entry. */
export async function deleteCustomerExtras(uid: string): Promise<void> {
  const [alerts, links] = await Promise.all([
    db.collection(STOCK_ALERTS).where("uid", "==", uid).get(),
    db.collection(TRACKING_LINKS).where("uid", "==", uid).get(),
  ]);
  const writer = db.bulkWriter();
  alerts.docs.forEach((d) => writer.delete(d.ref));
  links.docs.forEach((d) => writer.delete(d.ref));
  writer.delete(db.collection(AREA_WAITLIST).doc(uid));
  await writer.close();
}

