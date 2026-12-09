/**
 * Customer-facing extras (purple redesign, 2026-12): pure helpers, so the
 * rules about what is shown or accepted are unit-tested without Firestore.
 *
 * Collections (all written only by Cloud Functions unless noted):
 *   publicStores/{storeId}      what customers may see about a store
 *   publicStats/{areaId}_{day}  orders delivered per area per IST day
 *   productPairs/{productId}    "often bought together" product ids
 *   stockAlerts/{id}            "notify me" (written by the customer)
 *   areaWaitlist/{uid}          "notify me when you open here"
 *   trackingLinks/{token}       shared live-tracking links
 */

export const PUBLIC_STORES = "publicStores";
export const PUBLIC_STATS = "publicStats";
export const PRODUCT_PAIRS = "productPairs";
export const STOCK_ALERTS = "stockAlerts";
export const AREA_WAITLIST = "areaWaitlist";
export const TRACKING_LINKS = "trackingLinks";

/** Checkout delivery instructions the app offers (order.deliveryInstructions). */
export const DELIVERY_INSTRUCTIONS = ["no_doorbell", "leave_at_door", "call_on_arrival", "pet_at_home"] as const;
export type DeliveryInstruction = (typeof DELIVERY_INSTRUCTIONS)[number];

/** Known instructions only, each once, in the app's order. Anything else is dropped. */
export function parseInstructions(v: unknown): DeliveryInstruction[] {
  if (!Array.isArray(v)) return [];
  const asked = new Set(v.filter((x): x is string => typeof x === "string"));
  return DELIVERY_INSTRUCTIONS.filter((i) => asked.has(i));
}

/**
 * The customer-safe part of stores/{id}: no phone, no address line (the
 * rider app has those). `null` when the store is gone or switched off.
 */
export function publicStoreFrom(d: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!d || d.isActive === false) return null;
  const hours = d.hours as { open?: unknown; close?: unknown } | null | undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    name: typeof d.name === "string" ? d.name : "",
    serviceAreaId: typeof d.serviceAreaId === "string" ? d.serviceAreaId : null,
    hours:
      hours && typeof hours.open === "string" && typeof hours.close === "string"
        ? { open: hours.open, close: hours.close }
        : null,
    lat: num(d.lat),
    lng: num(d.lng),
  };
}

/** 1–5 whole stars, or null. */
export function parseStars(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5 ? v : null;
}

/** An optional rating comment, trimmed and capped. */
export function parseComment(v: unknown, max = 300): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim().replace(/\s+/g, " ");
  return t ? t.slice(0, max) : null;
}

/**
 * "Back in stock": the (area, variant) pairs whose best offer went from
 * out of stock to in stock between two `products/{id}.areaBest` maps.
 * A pair that is new (no offer before) doesn't count: nobody could have
 * been waiting for it in that area.
 */
export function backInStock(
  before: Record<string, Record<string, { inStock?: unknown }>> | undefined,
  after: Record<string, Record<string, { inStock?: unknown }>> | undefined,
): { areaId: string; variantId: string }[] {
  const out: { areaId: string; variantId: string }[] = [];
  for (const [areaId, variants] of Object.entries(after ?? {})) {
    for (const [variantId, best] of Object.entries(variants ?? {})) {
      const was = before?.[areaId]?.[variantId];
      if (was && was.inStock === false && best?.inStock !== false) out.push({ areaId, variantId });
    }
  }
  return out;
}

/** A stockAlerts doc id: one alert per customer, variant and area. */
export function stockAlertId(uid: string, productId: string, variantId: string, areaId: string): string {
  return `${uid}_${productId}_${variantId}_${areaId}`;
}

/**
 * "Often bought together": for each product, the others that most often
 * shared an order with it (at least [minTogether] orders), best first,
 * at most [max]. Each order counts a pair once, however many units.
 */
export function boughtTogether(
  orders: string[][],
  max = 8,
  minTogether = 2,
): Map<string, string[]> {
  const pairs = new Map<string, Map<string, number>>();
  for (const items of orders) {
    const ids = [...new Set(items)];
    if (ids.length < 2 || ids.length > 40) continue;
    for (const a of ids) {
      const row = pairs.get(a) ?? new Map<string, number>();
      for (const b of ids) if (a !== b) row.set(b, (row.get(b) ?? 0) + 1);
      pairs.set(a, row);
    }
  }
  const out = new Map<string, string[]>();
  for (const [a, row] of pairs) {
    const best = [...row]
      .filter(([, n]) => n >= minTogether)
      .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
      .slice(0, max)
      .map(([id]) => id);
    if (best.length) out.set(a, best);
  }
  return out;
}

/** What a shared tracking page may show: no address, phone or prices. */
export function publicTracking(order: Record<string, unknown>): {
  status: string;
  etaMinutes: number | null;
  placedAtMs: number | null;
  riderFirstName: string | null;
  itemCount: number;
} {
  const ms = (v: unknown) =>
    v && typeof (v as { toMillis?: unknown }).toMillis === "function" ? (v as { toMillis: () => number }).toMillis() : null;
  const rider = typeof order.riderName === "string" ? order.riderName.trim().split(/\s+/)[0] || null : null;
  const items = Array.isArray(order.items) ? (order.items as { quantity?: unknown }[]) : [];
  return {
    status: typeof order.status === "string" ? order.status : "placed",
    etaMinutes: typeof order.etaMinutes === "number" ? order.etaMinutes : null,
    placedAtMs: ms(order.placedAt),
    riderFirstName: rider,
    itemCount: items.reduce((s, i) => s + (typeof i.quantity === "number" ? i.quantity : 0), 0),
  };
}

/** A shared link stops working this long after delivery or cancellation. */
export const TRACKING_LINK_GRACE_MS = 60 * 60_000;

/** True while a shared link may still show the order. */
export function trackingLinkLive(order: Record<string, unknown> | undefined, nowMs: number): boolean {
  if (!order) return false;
  const status = order.status;
  if (status !== "delivered" && status !== "cancelled") return true;
  const end = order.deliveredAt ?? order.cancelledAt ?? order.updatedAt;
  const endMs =
    end && typeof (end as { toMillis?: unknown }).toMillis === "function" ? (end as { toMillis: () => number }).toMillis() : null;
  return endMs != null && nowMs - endMs < TRACKING_LINK_GRACE_MS;
}
