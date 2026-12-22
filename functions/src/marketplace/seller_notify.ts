import { type DocumentReference, FieldValue, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import { expireAt } from "../notifications/inbox";
import { db, messaging } from "../shared/firebase";
import { SELLERS } from "./model";

/**
 * Pushes to every device of a seller's logins (sellers/{id}/devices, from
 * sellerRegisterDevice) and keeps an inbox row. New orders are data-only,
 * high priority: the seller app rings and shows the order full-screen
 * until accepted (docs/MARKETPLACE.md → Seller app). Best effort: a failed
 * push never fails the order step that triggered it.
 */
export type SellerEvent =
  | "new_order"
  | "escalate"
  | "rider_arrived"
  | "cancelled"
  | "subscription_reminder"
  | "subscription_expired"
  | "licence_expired"
  | "product_approved"
  | "product_rejected"
  | "product_taken_down"
  | "subcategory_added"
  | "subcategory_refused"
  | "return_coming"
  | "return_picked"
  | "return_arrived";

const TEXT: Record<SellerEvent, { title: string; body: string }> = {
  new_order: { title: "New order", body: "Accept it in the Zyppi Seller app." },
  escalate: { title: "Order waiting", body: "Accept the order now — Zyppi support has been alerted." },
  rider_arrived: { title: "Rider arrived", body: "Hand over after entering the rider's pickup code." },
  cancelled: { title: "Order cancelled", body: "Don't pack this order." },
  subscription_reminder: { title: "Plan renews soon", body: "Your Zyppi plan renews in a few days. Keep the fee ready." },
  subscription_expired: { title: "Products hidden", body: "Your plan fee is unpaid. Pay it to show your products again." },
  licence_expired: { title: "FSSAI licence expired", body: "Your products are paused. Upload your renewed licence." },
  product_approved: { title: "Product approved", body: "Set your price and stock to start selling it." },
  product_rejected: { title: "Product not approved", body: "Open the app to see why and fix it." },
  product_taken_down: { title: "Product taken down", body: "Zyppi removed one of your products. Open the app to see why." },
  subcategory_added: { title: "Sub-category added", body: "Your new sub-category is live and your product is in it." },
  subcategory_refused: { title: "Sub-category not added", body: "Your product stays in its main category." },
  return_coming: { title: "Return coming", body: "A customer is returning items to your store. A rider will bring them." },
  return_picked: { title: "Return on the way", body: "The rider has collected the return and is coming to your store." },
  return_arrived: { title: "Rider here with a return", body: "Check the items and enter the rider's return code to receive them." },
};

/** How long a seller inbox row stays (Firestore TTL on `expireAt`). */
export const SELLER_INBOX_KEEP_DAYS = 90;

/**
 * One sellers/{id}/inbox row: the shape the seller app reads
 * (inbox_screen.dart InboxEntry: kind, orderId, title, body, read, at).
 * An unknown kind shows the server's title and body.
 */
export function sellerInboxRow(
  kind: string,
  text: { title: string; body: string },
  orderId = "",
  extra: Record<string, string> = {},
  nowMs = Date.now(),
) {
  return {
    kind,
    orderId,
    ...text,
    ...extra,
    read: false,
    at: FieldValue.serverTimestamp(),
    expireAt: expireAt(nowMs, SELLER_INBOX_KEEP_DAYS),
  };
}

/** A multicast takes at most 500 tokens (FCM limit). */
export const MAX_MULTICAST = 500;

type Target = { ref: DocumentReference; token: string };

function deviceTargets(docs: QueryDocumentSnapshot[]): Target[] {
  return docs
    .flatMap((d) => {
      const token = d.get("token");
      return typeof token === "string" && token ? [{ ref: d.ref, token }] : [];
    })
    .slice(0, MAX_MULTICAST);
}

/** Forget tokens of uninstalled apps. */
async function forgetDeadTokens(targets: Target[], responses: { error?: { code?: string } }[]): Promise<void> {
  await Promise.all(
    responses.map((r, i) =>
      r.error?.code?.includes("registration-token") ? targets[i].ref.delete() : Promise.resolve(),
    ),
  );
}

export async function notifySeller(
  sellerId: string,
  orderId: string,
  kind: SellerEvent,
  /** Extra string fields for the app (e.g. returnId, a line of what's coming). */
  extra: Record<string, string> = {},
): Promise<void> {
  try {
    const seller = db.collection(SELLERS).doc(sellerId);
    const [devices] = await Promise.all([
      seller.collection("devices").get(),
      seller.collection("inbox").add(sellerInboxRow(kind, TEXT[kind], orderId, extra)),
    ]);
    const targets = deviceTargets(devices.docs);
    if (!targets.length) return;
    const ringing = kind === "new_order" || kind === "escalate";
    const res = await messaging.sendEachForMulticast({
      tokens: targets.map((t) => t.token),
      data: { type: kind, orderId, ...TEXT[kind], ...extra },
      android: ringing
        ? { priority: "high", ttl: 10 * 60_000 }
        : { priority: "high", notification: { ...TEXT[kind], channelId: "orders" } },
    });
    await forgetDeadTokens(targets, res.responses);
  } catch (e) {
    console.warn("notifySeller failed", sellerId, orderId, kind, e);
  }
}

/**
 * The order stopped waiting for this shop (another phone accepted it, it
 * expired or was dropped): every other device of the shop stops ringing.
 * Data-only and high priority so a killed app's background handler gets it;
 * the ttl lets an offline phone still get it (its ring times out after
 * 10 min anyway). No inbox row. Best effort, like notifySeller.
 */
export async function stopSellerRing(sellerId: string, orderId: string): Promise<void> {
  try {
    const devices = await db.collection(SELLERS).doc(sellerId).collection("devices").get();
    const targets = deviceTargets(devices.docs);
    if (!targets.length) return;
    const res = await messaging.sendEachForMulticast({
      tokens: targets.map((t) => t.token),
      data: { type: "no_longer_pending", orderId },
      android: { priority: "high", ttl: 10 * 60_000 },
    });
    await forgetDeadTokens(targets, res.responses);
  } catch (e) {
    console.warn("stopSellerRing failed", sellerId, orderId, e);
  }
}
