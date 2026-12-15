import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { onDocumentWritten } from "firebase-functions/firestore";
import { db } from "../shared/firebase";
import {
  AREAS,
  EVENTS,
  EVENT_MARKER_TTL_MS,
  type Labels,
  STATS,
  type StatsDelta,
  type Tree,
  payoutMayChange,
  payoutMove,
  payoutWanted,
  statsDeltas,
  statsHomeOf,
  countedHome,
} from "./model";
import { legacyStatsCounted, opsRef, payoutTotalsOf } from "../orders/ops";
import { PUBLIC_STATS } from "../customer/model";
import { HOT } from "../shared/scaling";

/** Applied-event markers are only needed while a retry could still come. */

/** Nested `FieldValue.increment`s for a set-with-merge. */
export function increments(t: Tree): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(t)) {
    out[k] = typeof v === "number" ? FieldValue.increment(v) : increments(v);
  }
  return out;
}

function docData(d: StatsDelta): Record<string, unknown> {
  const data: Record<string, unknown> = {
    ...increments(d.counts),
    date: d.day,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (d.areaId) data.areaId = d.areaId;
  if (Object.keys(d.labels).length) data.names = d.labels as Labels;
  return data;
}

/**
 * Keeps `stats/*` in step with every order write (see stats/model.ts).
 * Writes that change nothing counted cost no Firestore writes. Each event
 * is applied once: a marker doc is created in the same transaction.
 */
// Retried on failure (audit DA-03): the event-id marker makes a retry a no-op once applied.
export const onOrderWritten = onDocumentWritten({ ...HOT, document: "orders/{orderId}", retry: true }, async (event) =>
  applyOrderStats(event.id, event.params.orderId, event.data?.before?.data(), event.data?.after?.data()),
);

/**
 * onOrderWritten's work. Everything but payout / margin is `after − before`.
 * Payout / margin (Batch 3) come from orders/{id}/private/ops: on a write
 * that may change them ([payoutMayChange]: created, cancelled, items) the
 * transaction reads ops and the order as it is now, and applies
 * `wanted − ops.statsCounted`, saving the new statsCounted, so an
 * out-of-order or repeated event can't count twice. statsCounted.home
 * records the day / area it was counted under (QA D2): if the order's day
 * or area ever moves, the count leaves the old home and the wanted amount
 * goes to the new one ([payoutMove]). Orders without an ops doc (from
 * before Batch 3) keep the old counting from their own fields.
 */
export async function applyOrderStats(
  eventId: string,
  orderId: string,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): Promise<void> {
  const readOps = payoutMayChange(before, after);
  // Without an ops read, payout / margin can't change: leave them out.
  if (!readOps && !statsDeltas(before, after, false).length) return;

  const marker = db.collection(STATS).doc(EVENTS).collection("ids").doc(eventId);
  const orderRef = db.collection("orders").doc(orderId);
  await db.runTransaction(async (tx) => {
    if ((await tx.get(marker)).exists) return;
    let deltas: StatsDelta[];
    let saveCounted: (() => void) | null = null;
    if (!readOps) {
      deltas = statsDeltas(before, after, false);
    } else {
      const [ops, now] = await tx.getAll(opsRef(orderRef), orderRef);
      if (!ops.exists) {
        deltas = statsDeltas(before, after, true); // older order: the old counting
      } else {
        const current = now.exists ? now.data() : undefined;
        const wanted = payoutWanted(current, payoutTotalsOf(current, ops.data()));
        const raw = ops.get("statsCounted") as { payoutPaise?: number; marginPaise?: number; home?: unknown } | undefined;
        // An ops doc without statsCounted: what the old counting had counted.
        const counted = raw ? { payoutPaise: raw.payoutPaise ?? 0, marginPaise: raw.marginPaise ?? 0 } : legacyStatsCounted(before);
        const newHome = statsHomeOf(current ?? before);
        // No stored home (older docs): counted where the order was before this event.
        const { extras, save } = payoutMove(wanted, counted, countedHome(raw?.home, before, newHome), newHome);
        deltas = statsDeltas(before, after, false, extras);
        if (save && extras.length) saveCounted = () => tx.update(ops.ref, { statsCounted: save });
      }
    }
    if (!deltas.length) return;
    tx.create(marker, {
      orderId,
      expireAt: Timestamp.fromMillis(Date.now() + EVENT_MARKER_TTL_MS),
    });
    saveCounted?.();
    for (const d of deltas) {
      tx.set(db.doc(`${STATS}/${d.path}`), docData(d), { merge: true });
      // Customers see one number from the per-area doc: orders delivered
      // there today ("38 orders delivered near you today").
      const delivered = d.counts.delivered;
      if (d.areaId && d.path.startsWith(`${AREAS}/`) && typeof delivered === "number" && delivered !== 0) {
        tx.set(
          db.collection(PUBLIC_STATS).doc(`${d.areaId}_${d.day}`),
          { areaId: d.areaId, date: d.day, delivered: FieldValue.increment(delivered) },
          { merge: true },
        );
      }
    }
  });
}
