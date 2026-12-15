import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/https";
import { logger } from "firebase-functions";
import { restock } from "../admin/orders";
import { COUPONS } from "../coupons/model";
import { event } from "../dispatch/delivery";
import { type PickupStop, sellerOnlyOrderReady } from "../dispatch/pickups";
import { SELLERS } from "../marketplace/model";
import { type PayURefunds, payURefunds } from "../payments/payu";
import { queueRefundInTx, sendRefund } from "../payments/refunds";
import { pushOrderCustomer } from "../push";
import { RESERVED_STORES, reservedStoresOf } from "../catalog/reservations";
import { db } from "../shared/firebase";
import { logLifecycle } from "../shared/log";
import type { Actor } from "../shared/roles";
import { writeWalletEntry } from "../wallet/ledger";
import { COD, ONLINE_METHODS, sellerSummary } from "./quote";
import { buildOrderOps, legacyStatsCounted, opsLinesOf, opsRef, withLineAmounts, withoutLineMoney } from "./ops";

/**
 * Audit S5: one seller who can't fulfil (rejects, or never accepts) no
 * longer cancels the whole order. Their lines are dropped and refunded;
 * the rest of the order goes on. When nothing would be left, the caller
 * cancels the whole order as before ([planSellerDrop] returns null).
 *
 * Money: the dropped lines' price minus their share of the coupon
 * discount comes back; the delivery / handling fee and tip stay (the
 * order is still delivered). Paid online → PayU refund first, any rest
 * to the wallet; cash on delivery → less cash to collect, any rest
 * (paid from the wallet) to the wallet; wallet-paid → the wallet.
 */

interface Item {
  productId: string;
  variantId: string;
  name?: string;
  quantity: number;
  pricePaise: number;
  sellerId: string;
  sellerName?: string;
  payoutPaise: number;
  marginPaise: number;
}

interface Allocation {
  storeId: string;
  sellerId?: string | null;
  productId: string;
  variantId: string;
  quantity: number;
}

type Stops = Record<string, Partial<PickupStop>>;

export interface DropPlan {
  dropped: Item[];
  kept: Item[];
  droppedAllocations: Allocation[];
  keptAllocations: Allocation[];
  /** Pickup stops (store ids) that go away. */
  droppedStops: string[];
  itemPaise: number;
  discountSharePaise: number;
  /** What the customer gets back: itemPaise − discountSharePaise. */
  valuePaise: number;
  /** Of valuePaise: refunded through PayU. */
  refundPaise: number;
  /** Of valuePaise: less cash to collect at the door. */
  cashCutPaise: number;
  /** Of valuePaise: credited to the wallet. */
  walletPaise: number;
}

/** "productId|variantId": one order line of a seller. */
export const lineKey = (l: { productId: string; variantId: string }) => `${l.productId}|${l.variantId}`;

/**
 * The drop of `sellerIds`' lines from `order`, or null when it can't be a
 * partial drop (nothing would be left, nothing of theirs is in it, or an
 * old order without allocations): cancel the whole order then. Pure.
 *
 * With `lines` (lineKey values), only those lines of the sellers go (an
 * item ran out while packing); a seller's pickup stop goes only when none
 * of their lines is left.
 */
export function planSellerDrop(
  order: Record<string, unknown>,
  sellerIds: readonly string[],
  lines?: ReadonlySet<string>,
): DropPlan | null {
  const drop = new Set(sellerIds);
  const goes = (l: { sellerId?: string | null; productId: string; variantId: string }) =>
    l.sellerId != null && drop.has(l.sellerId) && (!lines || lines.has(lineKey(l)));
  const items = (order.items ?? []) as Item[];
  const dropped = items.filter(goes);
  const kept = items.filter((i) => !goes(i));
  const allocations = (order.allocations ?? []) as Allocation[];
  const droppedAllocations = allocations.filter(goes);
  if (!dropped.length || !kept.length || !droppedAllocations.length) return null;
  if (typeof order.replacementOf === "string") return null; // a claim paid it: keep it simple

  const stillSelling = new Set(kept.map((i) => i.sellerId));
  const pickups = (order.pickups ?? {}) as Stops;
  const droppedStops = Object.entries(pickups)
    .filter(([, s]) => s?.sellerId != null && drop.has(s.sellerId) && !stillSelling.has(s.sellerId))
    .map(([id]) => id);

  const itemTotal = (order.itemTotalPaise as number | undefined) ?? items.reduce((a, i) => a + i.pricePaise * i.quantity, 0);
  const itemPaise = dropped.reduce((a, i) => a + i.pricePaise * i.quantity, 0);
  const discount = (order.discountPaise as number | undefined) ?? 0;
  const discountSharePaise = itemTotal > 0 ? Math.floor((discount * itemPaise) / itemTotal) : 0;
  const valuePaise = Math.max(0, itemPaise - discountSharePaise);

  const payment = (order.payment ?? {}) as Record<string, unknown>;
  const method = (payment.method ?? order.paymentMethod) as string | undefined;
  const walletLeft = Math.max(0, ((order.walletPaise as number | undefined) ?? 0) - ((order.walletRefundedPaise as number | undefined) ?? 0));
  let refundPaise = 0;
  let cashCutPaise = 0;
  if (method && ONLINE_METHODS.includes(method) && payment.status === "succeeded") {
    const onlineLeft = Math.max(0, ((payment.amountPaise as number | undefined) ?? 0) - ((order.refundedPaise as number | undefined) ?? 0));
    refundPaise = Math.min(valuePaise, onlineLeft);
  } else if (method === COD) {
    cashCutPaise = Math.min(valuePaise, (order.cashToCollectPaise as number | undefined) ?? 0);
  }
  const walletPaise = Math.min(valuePaise - refundPaise - cashCutPaise, walletLeft);

  return {
    dropped,
    kept,
    droppedAllocations,
    keptAllocations: allocations.filter((a) => !goes(a)),
    droppedStops,
    itemPaise,
    discountSharePaise,
    valuePaise,
    refundPaise,
    cashCutPaise,
    walletPaise,
  };
}

/** Thrown inside the drop's transaction: cancel the whole order instead. */
export const WHOLE_ORDER = "WHOLE_ORDER";

export interface DropResult {
  valuePaise: number;
  refund: { refundId: string; status: string } | null;
}

/**
 * Drops `sellerIds`' lines (see the file comment) in one transaction:
 * stock back, totals and seller payouts re-worked, money returned, the
 * sellers marked `statusLabel` and counted at fault (stats.cancelled,
 * since the order itself isn't cancelled). Throws HttpsError(WHOLE_ORDER)
 * when nothing would be left: the caller cancels the order instead.
 * `guard` re-checks the order as read in the transaction.
 */
export async function dropSellers(
  actor: Actor,
  orderId: string,
  sellerIds: readonly string[],
  opts: {
    reason: string;
    statusLabel: "rejected" | "expired";
    guard?: (order: Record<string, unknown>) => void;
    issueBy: string;
    /** Only these lines (lineKey); the seller stays on the order if any of theirs is left. */
    lines?: ReadonlySet<string>;
  },
  payu: PayURefunds = payURefunds,
): Promise<DropResult> {
  const ref = db.collection("orders").doc(orderId);
  let sellerName = "A shop";
  const queued = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Order not found");
    const d = snap.data()!;
    opts.guard?.(d);
    if (d.status !== "placed") throw new HttpsError("failed-precondition", WHOLE_ORDER);
    const plan = planSellerDrop(d, sellerIds, opts.lines);
    if (!plan) throw new HttpsError("failed-precondition", WHOLE_ORDER);
    sellerName = plan.dropped[0]?.sellerName ?? sellerName;

    // Reads (ops; restock reads the inventory) before any write.
    const opsSnap = await tx.get(opsRef(ref));
    const ops = opsSnap.exists ? opsSnap.data() : undefined;
    await restock(tx, orderId, { ...d, allocations: plan.droppedAllocations }, actor);

    const pickups = (d.pickups ?? {}) as Stops;
    const keptStops: Stops = Object.fromEntries(Object.entries(pickups).filter(([id]) => !plan.droppedStops.includes(id)));
    const keptStores = new Set(plan.keptAllocations.map((a) => a.storeId));
    // Sellers with lines left stay on the order (a partial line drop).
    const leftWith = new Set(plan.kept.map((i) => i.sellerId));
    const gone = sellerIds.filter((id) => !leftWith.has(id));
    const status = { ...((d.sellerStatus ?? {}) as Record<string, string>) };
    for (const id of gone) status[id] = opts.statusLabel;
    const stillPending = Object.values(status).some((s) => s === "pending");
    // Payout / margin per unit: private/ops first (Batch 3), else the item's own.
    const kept = withLineAmounts(plan.kept as unknown as Record<string, unknown>[], ops) as unknown as Item[];
    const summary = sellerSummary(kept);
    const now = Timestamp.now();

    const update: Record<string, unknown> = {
      // Batch 3 R2: no money on the order (the customer can read it); the
      // kept lines' payout / margin and the new totals live in ops only.
      items: plan.kept.map((i) => withoutLineMoney(i as unknown as Record<string, unknown>)),
      allocations: plan.keptAllocations,
      itemTotalPaise: FieldValue.increment(-plan.itemPaise),
      discountPaise: FieldValue.increment(-plan.discountSharePaise),
      totalPaise: FieldValue.increment(-plan.valuePaise),
      // An order from before R2 may still carry the old totals: they'd be
      // stale now, and ops (below) has the new ones.
      sellerTotals: FieldValue.delete(),
      payoutTotalPaise: FieldValue.delete(),
      marginTotalPaise: FieldValue.delete(),
      pickupOrder: ((d.pickupOrder ?? []) as string[]).filter((id) => !plan.droppedStops.includes(id)),
      pickupCount: Object.keys(keptStops).length,
      sellersPending: stillPending,
      ...(stillPending ? {} : { sellerAcceptDeadline: null }),
      removedItems: FieldValue.arrayUnion({
        sellerIds: [...sellerIds],
        sellerName,
        items: plan.dropped.map((i) => ({ productId: i.productId, variantId: i.variantId, name: i.name ?? "", quantity: i.quantity, pricePaise: i.pricePaise })),
        valuePaise: plan.valuePaise,
        refundPaise: plan.refundPaise,
        walletPaise: plan.walletPaise,
        cashCutPaise: plan.cashCutPaise,
        reason: opts.reason.slice(0, 300),
        at: now,
      }),
      updatedAt: FieldValue.serverTimestamp(),
    };
    for (const id of plan.droppedStops) update[`pickups.${id}`] = FieldValue.delete();
    // A partial line drop: the rider's list at a stop that stays loses them.
    if (opts.lines) {
      const sellers = new Set(sellerIds);
      for (const [id, stop] of Object.entries(keptStops)) {
        if (stop?.sellerId == null || !sellers.has(stop.sellerId)) continue;
        const items = (stop.items ?? []) as { productId: string; variantId: string }[];
        const left = items.filter((i) => !opts.lines!.has(lineKey(i)));
        if (left.length !== items.length) update[`pickups.${id}.items`] = left;
      }
    }
    const prevIssues = (d.sellerIssues ?? {}) as Record<string, { reported?: unknown } | undefined>;
    for (const id of sellerIds) {
      // Keep the shop's own "reported" mark (sellerReportIssue counts once per order).
      const reported = prevIssues[id]?.reported === true ? { reported: true } : {};
      update[`sellerIssues.${id}`] = { note: opts.reason.slice(0, 300), at: now, by: opts.issueBy, ...reported };
      if (!gone.includes(id)) {
        // Some of their lines are left: they still pack the rest.
        tx.set(db.collection(SELLERS).doc(id), { stats: { itemsMissing: FieldValue.increment(1) } }, { merge: true });
        continue;
      }
      update[`sellerStatus.${id}`] = opts.statusLabel;
      // The order isn't cancelled, so settlement won't count it: count it here.
      tx.set(db.collection(SELLERS).doc(id), { stats: { cancelled: FieldValue.increment(1) } }, { merge: true });
    }
    if (reservedStoresOf(d).length) {
      update[RESERVED_STORES] = reservedStoresOf(d).filter((s) => keptStores.has(s));
    }
    if (plan.cashCutPaise > 0) {
      update.cashToCollectPaise = FieldValue.increment(-plan.cashCutPaise);
      update["payment.amountPaise"] = FieldValue.increment(-plan.cashCutPaise);
    }
    if (d.couponRedeemed === true && typeof d.couponCode === "string" && plan.discountSharePaise > 0) {
      tx.set(db.collection(COUPONS).doc(d.couponCode), { totalDiscountPaise: FieldValue.increment(-plan.discountSharePaise) }, { merge: true });
    }
    if (d.countedForUser === true && typeof d.userId === "string") {
      tx.set(db.collection("users").doc(d.userId), { totalSpentPaise: FieldValue.increment(-plan.valuePaise) }, { merge: true });
    }
    if (plan.walletPaise > 0 && typeof d.userId === "string") {
      writeWalletEntry(tx, d.userId, `drop_${orderId}_${[...sellerIds].sort().join("_")}`.slice(0, 1400), {
        type: "cancel",
        amountPaise: plan.walletPaise,
        reason: "Items removed from your order",
        orderId,
        by: actor.uid,
      });
      update.walletRefundedPaise = FieldValue.increment(plan.walletPaise);
    }
    // The shops left have all packed: the order is packed now.
    const packNow = sellerOnlyOrderReady(keptStops);
    if (packNow) {
      update.status = "packed";
      update.packedAt = FieldValue.serverTimestamp();
      event(tx, snap, "packed", actor.uid);
    }

    let refund: { refundId: string; mihpayid: string; amountPaise: number } | null = null;
    if (plan.refundPaise > 0) {
      const payment = (d.payment ?? {}) as Record<string, unknown>;
      if (!payment.providerReference) {
        logger.error("Dropped lines of an online order with no PayU id; refund left for finance", { orderId });
        update.refundStatus = "pending";
      } else {
        const q = queueRefundInTx(tx, actor, { orderId }, d, {
          amountPaise: plan.refundPaise,
          reason: `Items removed: ${opts.reason}`.slice(0, 300),
        });
        Object.assign(update, q.targetUpdate);
        refund = { refundId: q.refundId, mihpayid: q.mihpayid, amountPaise: q.amountPaise };
      }
    }
    tx.update(ref, update);
    // Same transaction: ops keeps the kept lines, the new totals and the
    // stops left.
    const opsUpdate: Record<string, unknown> = {
      lines: opsLinesOf(kept),
      sellerTotals: summary.sellerTotals,
      payoutTotalPaise: summary.payoutTotalPaise,
      marginTotalPaise: summary.marginTotalPaise,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (opsSnap.exists) {
      for (const id of plan.droppedStops) opsUpdate[`stops.${id}`] = FieldValue.delete();
      tx.update(opsSnap.ref, opsUpdate);
    } else {
      // An order without ops (Phase A missed it; R2-D3): build it from the
      // order as read here, with what stats counted under the old counting,
      // then apply the drop. The stats trigger then moves payout / margin
      // from that count to the new totals, once.
      const built = buildOrderOps(d, legacyStatsCounted(d));
      const stops = Object.fromEntries(Object.entries(built.stops).filter(([id]) => !plan.droppedStops.includes(id)));
      tx.create(opsSnap.ref, { ...built, ...opsUpdate, stops, createdAt: FieldValue.serverTimestamp() });
    }
    return { refund, valuePaise: plan.valuePaise };
  });

  logLifecycle("order.partial", {
    orderId,
    sellerIds: [...sellerIds],
    by: actor.uid,
    valuePaise: queued.valuePaise,
    refundPaise: queued.refund?.amountPaise ?? 0,
  });
  let refund: DropResult["refund"] = null;
  if (queued.refund) {
    const status = await sendRefund(queued.refund.refundId, queued.refund.mihpayid, queued.refund.amountPaise, payu);
    refund = { refundId: queued.refund.refundId, status };
  }
  try {
    await pushOrderCustomer(orderId, {
      title: "Some items were removed",
      body: `${sellerName} couldn't supply part of your order. ₹${(queued.valuePaise / 100).toFixed(2)} is coming back to you; the rest is on its way.`,
    }, { kind: "items_removed" });
  } catch (error) {
    logger.warn("items-removed push failed", { orderId, error: String(error) });
  }
  return { valuePaise: queued.valuePaise, refund };
}
