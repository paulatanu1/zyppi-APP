import { cashToCollect } from "../wallet/model";
import { type OpsData, type StatsHome, payoutTotalsOf } from "../orders/ops_model";
/**
 * Report counters, written only by the `onOrderWritten` trigger (and the
 * `backfill-stats` script), read by the admin dashboard and reports so they
 * never scan `orders`.
 *
 *   stats/daily/days/{yyyy-mm-dd}         every order, by the day it was placed
 *   stats/areas/days/{areaId}_{yyyy-mm-dd} the same, per service area
 *
 * Days are India time (UTC+5:30). An order counts on the day it was placed
 * for its whole life: cancelling or delivering it later changes that day's
 * counters, not today's.
 *
 * Each order "contributes" a tree of numbers (see [orderContribution]); a
 * write applies `after − before` as increments, so counters stay exact
 * however often an order changes.
 */

export const STATS = "stats";
export const DAYS = "days";
export const DAILY = "daily";
export const AREAS = "areas";
/** Event ids already applied (triggers can fire twice). */
export const EVENTS = "events";
/** How long an applied-event marker (stats/events/ids/{id}) is kept; TTL field `expireAt`. */
export const EVENT_MARKER_TTL_MS = 7 * 24 * 3600_000;

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;

/** Nested numbers; leaves are counts or paise. */
export interface Tree {
  [key: string]: number | Tree;
}

/** Nested display names (product and rider names) kept next to the counts. */
export interface Labels {
  [key: string]: string | Labels;
}

export interface Contribution {
  /** yyyy-mm-dd, India time. */
  day: string;
  areaId: string | null;
  counts: Tree;
  labels: Labels;
}

const COD = "Cash on delivery";

/** "Cash on delivery" → cod, "UPI" → upi, cards → card. */
export function methodKey(method: unknown): string {
  if (method === COD) return "cod";
  if (method === "UPI") return "upi";
  if (method === "Credit or debit card") return "card";
  if (method === "Wallet") return "wallet";
  if (method === "Replacement") return "replacement";
  return "other";
}

/** India-time calendar day and hour for an instant. */
export function istParts(ms: number): { day: string; hour: string } {
  const d = new Date(ms + IST_OFFSET_MS);
  const day = d.toISOString().slice(0, 10);
  const hour = String(d.getUTCHours()).padStart(2, "0");
  return { day, hour };
}

function millis(v: unknown): number | null {
  if (v && typeof (v as { toMillis?: unknown }).toMillis === "function") {
    return (v as { toMillis: () => number }).toMillis();
  }
  return null;
}

function int(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0;
}

/** Firestore map keys can't be empty; dots are fine in nested-object writes. */
function key(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/**
 * What one order adds to its day's counters, or null when it can't be
 * counted (no placedAt yet, or no data).
 */
export function orderContribution(
  order: Record<string, unknown> | undefined,
  /** Count the order's own payout / margin fields (the old counting). False:
   * they come from orders/{id}/private/ops instead ([payoutDelta]). */
  withPayout = true,
): Contribution | null {
  if (!order) return null;
  const placedMs = millis(order.placedAt);
  if (placedMs == null) return null;
  const { day, hour } = istParts(placedMs);
  const status = order.status as string | undefined;
  const total = int(order.totalPaise);
  const counts: Tree = { placed: 1 };
  const labels: Labels = {};

  const refunded = int(order.refundedPaise);
  if (refunded) counts.refundedPaise = refunded;

  if (status === "cancelled") {
    counts.cancelled = 1;
    counts.cancelledPaise = total;
    return { day, areaId: key(order.serviceAreaId), counts, labels };
  }

  counts.orders = 1;
  counts.gmvPaise = total;
  counts.itemPaise = int(order.itemTotalPaise);
  counts.discountPaise = int(order.discountPaise);
  counts.deliveryFeePaise = int(order.deliveryFeePaise);
  counts.handlingFeePaise = int(order.handlingFeePaise);
  counts.tipPaise = int(order.tipPaise);
  // Marketplace (Phase 7): what sellers are owed for their items and what
  // Zyppi keeps of the item value (its own stock + add-ons + supply margin).
  if (withPayout && (order.payoutTotalPaise != null || order.marginTotalPaise != null)) {
    counts.payoutPaise = int(order.payoutTotalPaise);
    counts.marginPaise = int(order.marginTotalPaise);
  }
  if (status === "delivered") counts.delivered = 1;

  // New vs repeat: customerOrderNo is set at checkout (orders from before
  // it existed are left out of both).
  const n = int(order.customerOrderNo);
  if (n === 1) counts.newCustomers = 1;
  else if (n > 1) counts.repeatOrders = 1;

  const method = methodKey((order.payment as { method?: unknown } | undefined)?.method ?? order.paymentMethod);
  counts.byMethod = { [method]: { orders: 1, paise: total } };
  counts.byHour = { [hour]: 1 };

  const products: Tree = {};
  const names: Labels = {};
  for (const raw of Array.isArray(order.items) ? order.items : []) {
    const item = raw as Record<string, unknown>;
    const id = key(item.productId);
    if (!id) continue;
    const qty = int(item.quantity);
    const prev = (products[id] as Tree | undefined) ?? { qty: 0, paise: 0 };
    products[id] = {
      qty: (prev.qty as number) + qty,
      paise: (prev.paise as number) + qty * int(item.pricePaise),
    };
    if (typeof item.name === "string") names[id] = item.name;
  }
  if (Object.keys(products).length) counts.products = products;
  if (Object.keys(names).length) labels.products = names;

  const coupon = key(order.couponCode);
  if (coupon) counts.coupons = { [coupon]: { uses: 1, discountPaise: int(order.discountPaise) } };

  const rider = key(order.riderId);
  if (rider && status === "delivered") {
    const deliveredMs = millis(order.deliveredAt);
    const eta = int(order.etaMinutes) || 30;
    const onTime = deliveredMs != null && deliveredMs - placedMs <= eta * 60_000 ? 1 : 0;
    counts.riders = {
      // Cash taken at the door (the wallet may have paid part of it).
      [rider]: { delivered: 1, onTime, codPaise: method === "cod" ? cashToCollect(order) : 0 },
    };
    if (typeof order.riderName === "string") labels.riders = { [rider]: order.riderName };
  }

  return { day, areaId: key(order.serviceAreaId), counts, labels };
}

/** a + sign·b, leaf by leaf. */
export function addInto(a: Tree, b: Tree, sign: 1 | -1): Tree {
  for (const [k, v] of Object.entries(b)) {
    if (typeof v === "number") {
      a[k] = ((a[k] as number | undefined) ?? 0) + sign * v;
    } else {
      const sub = (a[k] as Tree | undefined) ?? {};
      a[k] = addInto(typeof sub === "number" ? {} : sub, v, sign);
    }
  }
  return a;
}

/** Drops zero leaves and empty branches; null when nothing is left. */
export function prune(t: Tree): Tree | null {
  const out: Tree = {};
  for (const [k, v] of Object.entries(t)) {
    if (typeof v === "number") {
      if (v !== 0) out[k] = v;
    } else {
      const sub = prune(v);
      if (sub) out[k] = sub;
    }
  }
  return Object.keys(out).length ? out : null;
}

export interface StatsDelta {
  /** Path under `stats`, e.g. "daily/days/2026-11-15". */
  path: string;
  day: string;
  areaId: string | null;
  counts: Tree;
  labels: Labels;
}

export function dailyPath(day: string): string {
  return `${DAILY}/${DAYS}/${day}`;
}

export function areaPath(areaId: string, day: string): string {
  return `${AREAS}/${DAYS}/${areaId}_${day}`;
}

/** Counts added to one day (and area) on top of `after − before`. */
export interface ExtraCounts {
  day: string;
  areaId: string | null;
  counts: Tree;
}

/**
 * The increments one order write makes, per stats document. Empty when the
 * write doesn't change anything counted (e.g. only `updatedAt`).
 */
export function statsDeltas(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  withPayout = true,
  /** Extra counts for a day (and area): the payout / margin change from ops (two homes when it moved). */
  extra: ExtraCounts | ExtraCounts[] | null = null,
): StatsDelta[] {
  const docs = new Map<string, StatsDelta>();
  const apply = (c: Contribution | null, sign: 1 | -1) => {
    if (!c) return;
    const targets: [string, string | null][] = [[dailyPath(c.day), null]];
    if (c.areaId) targets.push([areaPath(c.areaId, c.day), c.areaId]);
    for (const [path, areaId] of targets) {
      const d = docs.get(path) ?? { path, day: c.day, areaId, counts: {}, labels: {} };
      addInto(d.counts, c.counts, sign);
      if (sign === 1) d.labels = c.labels;
      docs.set(path, d);
    }
  };
  apply(orderContribution(before, withPayout), -1);
  apply(orderContribution(after, withPayout), 1);
  for (const e of extra == null ? [] : Array.isArray(extra) ? extra : [extra]) {
    const targets: [string, string | null][] = [[dailyPath(e.day), null]];
    if (e.areaId) targets.push([areaPath(e.areaId, e.day), e.areaId]);
    for (const [path, areaId] of targets) {
      const d = docs.get(path) ?? { path, day: e.day, areaId, counts: {}, labels: {} };
      addInto(d.counts, e.counts, 1);
      docs.set(path, d);
    }
  }

  const out: StatsDelta[] = [];
  for (const d of docs.values()) {
    const counts = prune(d.counts);
    if (counts) out.push({ ...d, counts });
  }
  return out;
}

/**
 * Sums contributions into whole documents (backfill), counting payout /
 * margin as the trigger does (Batch 3 R2, QA D4): an order with an ops doc
 * in `opsById` counts its ops totals ([opsStatsCounted]); one without keeps
 * the old counting from its own fields. Pass `orders` as a Map by order id
 * for the ops lookup (a plain list counts every order the old way).
 */
export function rebuild(
  orders: Record<string, unknown>[] | ReadonlyMap<string, Record<string, unknown>>,
  opsById: ReadonlyMap<string, OpsData> = new Map(),
): Map<string, StatsDelta> {
  const docs = new Map<string, StatsDelta>();
  const entries: [string | null, Record<string, unknown>][] = Array.isArray(orders)
    ? orders.map((o) => [null, o])
    : [...(orders as ReadonlyMap<string, Record<string, unknown>>)];
  for (const [id, o] of entries) {
    const ops = id != null ? opsById.get(id) : undefined;
    let deltas: StatsDelta[];
    if (ops) {
      const counted = opsStatsCounted(o, ops);
      const change = payoutDelta(counted, { payoutPaise: 0, marginPaise: 0 });
      deltas = statsDeltas(undefined, o, false, change && counted.home ? { ...counted.home, counts: change } : null);
    } else {
      deltas = statsDeltas(undefined, o);
    }
    for (const d of deltas) {
      const cur = docs.get(d.path);
      if (!cur) {
        docs.set(d.path, { ...d, counts: addInto({}, d.counts, 1), labels: mergeLabels({}, d.labels) });
      } else {
        addInto(cur.counts, d.counts, 1);
        mergeLabels(cur.labels, d.labels);
      }
    }
  }
  for (const d of docs.values()) d.counts = prune(d.counts) ?? {};
  return docs;
}

export function mergeLabels(a: Labels, b: Labels): Labels {
  for (const [k, v] of Object.entries(b)) {
    if (typeof v === "string") a[k] = v;
    else a[k] = mergeLabels(typeof a[k] === "object" ? (a[k] as Labels) : {}, v);
  }
  return a;
}

// ------------------------------------------------------------ payout / margin (Batch 3)

export interface PayoutCounts {
  payoutPaise: number;
  marginPaise: number;
}

/**
 * What the order's payout / margin should count now: nothing while it is
 * cancelled, gone or not yet placed; else its totals (ops first, then the
 * order's own fields).
 */
export function payoutWanted(order: Record<string, unknown> | undefined, totals: PayoutCounts | null): PayoutCounts {
  if (!order || order.status === "cancelled" || millis(order.placedAt) == null || !totals) {
    return { payoutPaise: 0, marginPaise: 0 };
  }
  return { payoutPaise: int(totals.payoutPaise), marginPaise: int(totals.marginPaise) };
}

/** The day and area an order counts under, or null (no placedAt / no data). */
export function statsHomeOf(order: Record<string, unknown> | undefined): StatsHome | null {
  const c = orderContribution(order, false);
  return c ? { day: c.day, areaId: c.areaId } : null;
}

/** A valid stored `statsCounted.home`, or null. */
export function storedHome(v: unknown): StatsHome | null {
  if (!v || typeof v !== "object") return null;
  const h = v as Record<string, unknown>;
  if (typeof h.day !== "string" || !h.day) return null;
  return { day: h.day, areaId: typeof h.areaId === "string" && h.areaId ? h.areaId : null };
}

/**
 * Where an order's statsCounted payout / margin was counted (QA L1): the
 * stored home, else the order's home before this event (what the older
 * counting used), else its home now.
 */
export function countedHome(
  stored: unknown,
  before: Record<string, unknown> | undefined,
  newHome: StatsHome | null,
): StatsHome | null {
  return storedHome(stored) ?? statsHomeOf(before) ?? newHome;
}

/**
 * What a full rebuild counts for an order with an ops doc, and so the
 * `statsCounted` backfill-stats --write saves: its wanted payout / margin
 * at its current home (no home when it has none).
 */
export function opsStatsCounted(
  order: Record<string, unknown> | undefined,
  ops: OpsData,
): PayoutCounts & { home?: StatsHome } {
  const wanted = payoutWanted(order, payoutTotalsOf(order, ops));
  const home = statsHomeOf(order);
  return home ? { ...wanted, home } : wanted;
}

/**
 * The trigger's payout / margin step (QA D2): counted at `oldHome` (the
 * stored home, or the current one when missing), wanted at `newHome`.
 * Same home: one delta `wanted − counted`. Moved (day or area changed):
 * `−counted` at the old home and `+wanted` at the new one. Returns the
 * extra counts (empty when nothing changes) and the statsCounted to save
 * (null when nothing changes).
 */
export function payoutMove(
  wanted: PayoutCounts,
  counted: PayoutCounts,
  oldHome: StatsHome | null,
  newHome: StatsHome | null,
): { extras: ExtraCounts[]; save: (PayoutCounts & { home: StatsHome }) | null } {
  const from = oldHome ?? newHome;
  const to = newHome ?? from;
  if (!from || !to) return { extras: [], save: null };
  const zero = { payoutPaise: 0, marginPaise: 0 };
  if (from.day === to.day && from.areaId === to.areaId) {
    const change = payoutDelta(wanted, counted);
    if (!change) return { extras: [], save: null };
    return { extras: [{ ...to, counts: change }], save: { ...pair(wanted), home: to } };
  }
  const out = payoutDelta(zero, counted);
  const into = payoutDelta(wanted, zero);
  const extras: ExtraCounts[] = [];
  if (out) extras.push({ ...from, counts: out });
  if (into) extras.push({ ...to, counts: into });
  // Nothing counted and nothing wanted: just record the new home.
  return { extras, save: { ...pair(wanted), home: to } };
}

const pair = (c: PayoutCounts): PayoutCounts => ({ payoutPaise: int(c.payoutPaise), marginPaise: int(c.marginPaise) });

/** wanted − counted, as stats counts (null when nothing changes). */
export function payoutDelta(wanted: PayoutCounts, counted: PayoutCounts): Tree | null {
  const payoutPaise = int(wanted.payoutPaise) - int(counted.payoutPaise);
  const marginPaise = int(wanted.marginPaise) - int(counted.marginPaise);
  if (!payoutPaise && !marginPaise) return null;
  return { payoutPaise, marginPaise };
}

/**
 * Whether a write may change what the order's payout / margin counts (so
 * the trigger reads ops): created or deleted, cancelled or un-cancelled,
 * items or the old total fields changed, or its day / area moved.
 */
export function payoutMayChange(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): boolean {
  if (!before || !after) return true;
  const sig = (o: Record<string, unknown>) =>
    JSON.stringify([
      o.status === "cancelled",
      millis(o.placedAt),
      o.serviceAreaId ?? null,
      o.payoutTotalPaise ?? null,
      o.marginTotalPaise ?? null,
      o.items ?? null,
    ]);
  return sig(before) !== sig(after);
}
