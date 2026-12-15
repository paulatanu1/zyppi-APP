import { type Point, isPoint } from "../dispatch/model";

/**
 * Batch 3 (audit C-3): what ops and finance need from an order but the
 * customer must not read moves to orders/{id}/private/ops (rules: ops and
 * finance only; never the customer or the rider):
 *
 *   stops        {storeId: {address, lat, lng, phone}}   pickup stop contact / place
 *   lines        {opsLineKey: {payoutPaise, marginPaise}} per unit, frozen at order time
 *   sellerTotals, payoutTotalPaise, marginTotalPaise
 *   statsCounted {payoutPaise, marginPaise, home?: {day, areaId}}
 *                                                         what stats/* already counts, and where
 *
 * Rollout: R1 wrote this doc and kept writing the old fields on orders/{id}
 * (pickups.{id}.address/lat/lng/phone, items[].payoutPaise/marginPaise,
 * sellerTotals, payoutTotalPaise, marginTotalPaise). R2 (now) writes them
 * only here: checkout writes the public stop map and items without money,
 * and a partial cancel removes the old totals (creating this doc first for
 * an order that has none). Readers still take this doc first and fall back
 * to the old fields, field by field, for orders Phase B of
 * scripts/migrate-b3-orders.ts hasn't scrubbed yet.
 *
 * Pure (no Firebase import) so the migration scripts can use it.
 */

export const ORDER_PRIVATE = "private";
export const OPS_DOC = "ops";

export interface OpsStop {
  address: string | null;
  lat: number | null;
  lng: number | null;
  phone: string | null;
}

export interface OpsLine {
  payoutPaise: number;
  marginPaise: number;
}

/** The stats day and area an order's payout / margin is counted under. */
export interface StatsHome {
  day: string;
  areaId: string | null;
}

export interface StatsCounted {
  payoutPaise: number;
  marginPaise: number;
  /**
   * Where it was counted (Batch 3 R2, QA D2). Missing (older docs, or
   * nothing counted yet): the order's current day / area.
   */
  home?: StatsHome;
}

export interface OrderOps {
  stops: Record<string, OpsStop>;
  lines: Record<string, OpsLine>;
  sellerTotals: Record<string, { itemTotalPaise: number; payoutPaise: number }>;
  payoutTotalPaise: number;
  marginTotalPaise: number;
  statsCounted: StatsCounted;
}

/** Anything read back from the ops doc (it may be missing or partial). */
export type OpsData = Partial<OrderOps> | Record<string, unknown> | undefined | null;

/**
 * Key of one order line in `lines`: seller + product + variant. Not the
 * partial-cancel `lineKey` (product + variant) alone: cart rows are per
 * offer, so one variant can come from two sellers in the same order.
 */
export const opsLineKey = (l: { sellerId?: unknown; productId?: unknown; variantId?: unknown }) =>
  `${typeof l.sellerId === "string" ? l.sellerId : ""}|${String(l.productId ?? "")}|${String(l.variantId ?? "")}`;

const int = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0);
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The private part of each pickup stop. */
export function opsStopsOf(pickups: unknown): Record<string, OpsStop> {
  const out: Record<string, OpsStop> = {};
  if (!isMap(pickups)) return out;
  for (const [id, raw] of Object.entries(pickups)) {
    const s = isMap(raw) ? raw : {};
    out[id] = { address: strOrNull(s.address), lat: numOrNull(s.lat), lng: numOrNull(s.lng), phone: strOrNull(s.phone) };
  }
  return out;
}

/**
 * QA D7: the opsLineKeys that two or more lines share with different
 * per-unit payout or margin. `lines` keeps one entry per key, so such an
 * order can't be stored without losing an amount: checkout refuses it and
 * the Phase B scrub skips it. Lines that share a key with the same amounts
 * are fine. Lines without amounts (already scrubbed) are ignored.
 */
export function opsLineConflicts(items: unknown): string[] {
  const seen = new Map<string, string>();
  const out = new Set<string>();
  for (const raw of Array.isArray(items) ? items : []) {
    if (!isMap(raw) || !("payoutPaise" in raw || "marginPaise" in raw)) continue;
    const k = opsLineKey(raw);
    const amounts = `${int(raw.payoutPaise)}|${int(raw.marginPaise)}`;
    const prev = seen.get(k);
    if (prev == null) seen.set(k, amounts);
    else if (prev !== amounts) out.add(k);
  }
  return [...out];
}

/** An order line without its payout / margin (what orders/{id}.items holds from R2). */
export function withoutLineMoney<T extends Record<string, unknown>>(item: T): Omit<T, "payoutPaise" | "marginPaise"> {
  const { payoutPaise: _p, marginPaise: _m, ...rest } = item;
  return rest;
}

/** Per-unit payout and margin of each line. */
export function opsLinesOf(items: unknown): Record<string, OpsLine> {
  const out: Record<string, OpsLine> = {};
  for (const raw of Array.isArray(items) ? items : []) {
    if (!isMap(raw)) continue;
    out[opsLineKey(raw)] = { payoutPaise: int(raw.payoutPaise), marginPaise: int(raw.marginPaise) };
  }
  return out;
}

/**
 * What stats/* counted for this order's payout and margin under the old
 * counting (orderContribution before Batch 3): nothing for a cancelled
 * order or one without placedAt, else the order's own totals when it has
 * them. The starting `statsCounted` for orders migrated from the old fields.
 */
export function legacyStatsCounted(order: Record<string, unknown> | undefined): StatsCounted {
  if (!order || order.status === "cancelled" || !hasMillis(order.placedAt)) return { payoutPaise: 0, marginPaise: 0 };
  if (order.payoutTotalPaise == null && order.marginTotalPaise == null) return { payoutPaise: 0, marginPaise: 0 };
  return { payoutPaise: int(order.payoutTotalPaise), marginPaise: int(order.marginTotalPaise) };
}

function hasMillis(v: unknown): boolean {
  return !!v && typeof (v as { toMillis?: unknown }).toMillis === "function";
}

/**
 * The ops doc built from an order that carries the old fields (a new
 * order's own data at checkout, or an existing order in the migration).
 */
export function buildOrderOps(order: Record<string, unknown>, statsCounted: StatsCounted): OrderOps {
  const totals: OrderOps["sellerTotals"] = {};
  if (isMap(order.sellerTotals)) {
    for (const [id, t] of Object.entries(order.sellerTotals)) {
      const m = isMap(t) ? t : {};
      totals[id] = { itemTotalPaise: int(m.itemTotalPaise), payoutPaise: int(m.payoutPaise) };
    }
  }
  return {
    stops: opsStopsOf(order.pickups),
    lines: opsLinesOf(order.items),
    sellerTotals: totals,
    payoutTotalPaise: int(order.payoutTotalPaise),
    marginTotalPaise: int(order.marginTotalPaise),
    statsCounted: { payoutPaise: int(statsCounted.payoutPaise), marginPaise: int(statsCounted.marginPaise) },
  };
}

/** Fields of a complete ops doc (the migration fills any that are missing). */
export const OPS_FIELDS = ["stops", "lines", "sellerTotals", "payoutTotalPaise", "marginTotalPaise", "statsCounted"] as const;

export function missingOpsFields(ops: OpsData): (typeof OPS_FIELDS)[number][] {
  const d = (ops ?? {}) as Record<string, unknown>;
  return OPS_FIELDS.filter((k) =>
    k === "payoutTotalPaise" || k === "marginTotalPaise" ? typeof d[k] !== "number" : !isMap(d[k]),
  );
}

export const opsComplete = (ops: OpsData) => !!ops && missingOpsFields(ops).length === 0;

// ------------------------------------------------------------ readers (new, then old)

/** Each seller's item total and payout: ops first, else the order's own. */
export function sellerTotalsOf(
  order: Record<string, unknown> | undefined,
  ops: OpsData,
): Record<string, { itemTotalPaise?: number; payoutPaise?: number }> {
  const o = (ops ?? {}) as Record<string, unknown>;
  if (isMap(o.sellerTotals)) return o.sellerTotals as Record<string, { itemTotalPaise?: number; payoutPaise?: number }>;
  return (isMap(order?.sellerTotals) ? order!.sellerTotals : {}) as Record<string, { itemTotalPaise?: number; payoutPaise?: number }>;
}

/** Per-unit payout and margin of one order line: ops first, else the item's own. */
export function lineAmounts(item: Record<string, unknown>, ops: OpsData): OpsLine {
  const lines = (ops ?? {}) as Record<string, unknown>;
  const l = isMap(lines.lines) ? lines.lines[opsLineKey(item)] : undefined;
  if (isMap(l) && typeof l.payoutPaise === "number") {
    return { payoutPaise: int(l.payoutPaise), marginPaise: int(l.marginPaise) };
  }
  return { payoutPaise: int(item.payoutPaise), marginPaise: int(item.marginPaise) };
}

/** Items with payout / margin filled from ops (or kept from the item). */
export function withLineAmounts<T extends Record<string, unknown>>(items: T[], ops: OpsData): (T & OpsLine)[] {
  return items.map((i) => ({ ...i, ...lineAmounts(i, ops) }));
}

/** The order's payout and margin totals: ops first, else the order's own (null when neither has them). */
export function payoutTotalsOf(order: Record<string, unknown> | undefined, ops: OpsData): StatsCounted | null {
  const o = (ops ?? {}) as Record<string, unknown>;
  if (typeof o.payoutTotalPaise === "number" || typeof o.marginTotalPaise === "number") {
    return { payoutPaise: int(o.payoutTotalPaise), marginPaise: int(o.marginTotalPaise) };
  }
  if (order && (order.payoutTotalPaise != null || order.marginTotalPaise != null)) {
    return { payoutPaise: int(order.payoutTotalPaise), marginPaise: int(order.marginTotalPaise) };
  }
  return null;
}

/** Where a pickup stop is: ops first, else the stop's own fields (older orders). */
export function stopPoint(storeId: string, stop: unknown, ops: OpsData): Point | null {
  const o = (ops ?? {}) as Record<string, unknown>;
  const fromOps = isMap(o.stops) && isMap(o.stops[storeId]) ? (o.stops[storeId] as Record<string, unknown>) : null;
  if (fromOps && isPoint({ lat: fromOps.lat, lng: fromOps.lng })) return { lat: fromOps.lat as number, lng: fromOps.lng as number };
  const s = isMap(stop) ? stop : {};
  return isPoint({ lat: s.lat, lng: s.lng }) ? { lat: s.lat as number, lng: s.lng as number } : null;
}

/**
 * The order's stops (in `pickups`) with lat/lng from ops where it has them.
 * Stops dropped from the order (partial cancel) stay out.
 */
export function stopsWithPoints<T extends Record<string, unknown>>(
  pickups: Record<string, T | undefined>,
  ops: OpsData,
): Record<string, T & { lat: number | null; lng: number | null }> {
  const out: Record<string, T & { lat: number | null; lng: number | null }> = {};
  for (const [id, s] of Object.entries(pickups)) {
    if (!s) continue;
    const p = stopPoint(id, s, ops);
    out[id] = { ...s, lat: p?.lat ?? null, lng: p?.lng ?? null };
  }
  return out;
}
