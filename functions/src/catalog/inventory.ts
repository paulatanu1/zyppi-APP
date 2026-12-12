import { FieldValue } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/https";
import { writeAudit } from "../shared/audit";
import { db } from "../shared/firebase";
import { type Actor, requireRole } from "../shared/roles";
import { SELLERS, inventoryIdFor, isZyppiStore } from "../marketplace/model";
import { sellerInboxRow } from "../marketplace/seller_notify";
import { PRODUCTS, type Variant } from "./model";
import { availableFromCount } from "./reservations";

export const INVENTORY = "inventory";
export const MOVEMENTS = "inventoryMovements";
export const STOCK_REASONS = ["restock", "count", "damage", "expired", "return", "correction"] as const;
export type StockReason = (typeof STOCK_REASONS)[number];
export const MAX_STOCK_ITEMS = 200;
export const MAX_QUANTITY = 100_000;

export interface StockItem {
  storeId: string;
  /** Whose stock: absent / "zyppi" = Zyppi's own; else a marketplace seller's. */
  sellerId?: string | null;
  productId: string;
  variantId: string;
  /**
   * add: change by `value` (may be negative); set: a shelf count (what's
   * sellable becomes `value` minus units held for open orders).
   */
  mode: "add" | "set";
  value: number;
}

/** Who is adjusting: staff (audited) or a seller login on its own shop. */
export type StockActor =
  | Actor
  | { uid: string; email: string | null; seller: { sellerId: string; storeId: string } };

/**
 * Whose row a change goes to. A seller's own shop only ever holds that
 * seller's stock, so the store decides there (a caller that leaves the
 * seller out would otherwise create a Zyppi row nothing sells from). A
 * Zyppi store holds Zyppi's stock and what sellers supply to it.
 */
export function stockOwner(storeSellerId: unknown, requested: string | null | undefined): string | null {
  if (isZyppiStore(storeSellerId)) return isZyppiStore(requested) ? null : requested!;
  const owner = String(storeSellerId);
  if (requested != null && requested !== owner) {
    throw new HttpsError("invalid-argument", "This shop only holds its own seller's stock");
  }
  return owner;
}

/**
 * Adjusts stock for up to 200 (store, seller, variant) rows in one
 * transaction and records each change in inventoryMovements (who, why,
 * before → after). Stock never goes below zero. A seller can only change
 * its own stock in its own shop. Exported for the emulator tests.
 */
export async function adjustStock(
  actor: StockActor,
  input: { items?: unknown; reason?: unknown; note?: unknown },
): Promise<{ updated: number }> {
  const scope = "seller" in actor ? actor.seller : null;
  const reason = input.reason as StockReason;
  if (!(STOCK_REASONS as readonly string[]).includes(reason)) {
    throw new HttpsError("invalid-argument", "Pick a reason");
  }
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 200) : "";
  const rowsIn = (Array.isArray(input.items) ? (input.items as StockItem[]) : []).map((it) =>
    scope && it && typeof it === "object" ? { ...it, storeId: scope.storeId, sellerId: scope.sellerId } : it,
  );
  if (rowsIn.length === 0 || rowsIn.length > MAX_STOCK_ITEMS) {
    throw new HttpsError("invalid-argument", `Send 1–${MAX_STOCK_ITEMS} rows`);
  }
  for (const it of rowsIn) {
    const ok =
      typeof it?.storeId === "string" && it.storeId &&
      typeof it.productId === "string" && it.productId &&
      typeof it.variantId === "string" && it.variantId &&
      (it.mode === "add" || it.mode === "set") &&
      Number.isInteger(it.value) && Math.abs(it.value) <= MAX_QUANTITY &&
      (it.mode === "add" || it.value >= 0) &&
      (it.sellerId == null || (typeof it.sellerId === "string" && /^[\w-]{1,128}$/.test(it.sellerId)));
    if (!ok) throw new HttpsError("invalid-argument", "Invalid stock row");
  }

  return db.runTransaction(async (tx) => {
    const storeIds = [...new Set(rowsIn.map((i) => i.storeId))];
    const productIds = [...new Set(rowsIn.map((i) => i.productId))];
    const stores = await tx.getAll(...storeIds.map((id) => db.collection("stores").doc(id)));
    const missingStore = stores.find((s) => !s.exists);
    if (missingStore) throw new HttpsError("not-found", `Store not found: ${missingStore.id}`);
    const storeSeller = new Map(stores.map((s) => [s.id, s.get("sellerId") as unknown]));
    const items = rowsIn.map((it) => ({ ...it, sellerId: stockOwner(storeSeller.get(it.storeId), it.sellerId) }));
    const ids = items.map((i) => inventoryIdFor(i.storeId, i.sellerId, i.variantId));
    if (new Set(ids).size !== ids.length) {
      throw new HttpsError("invalid-argument", "A variant appears twice for one store");
    }
    const [products, rows] = await Promise.all([
      tx.getAll(...productIds.map((id) => db.collection(PRODUCTS).doc(id))),
      tx.getAll(...ids.map((id) => db.collection(INVENTORY).doc(id))),
    ]);
    const variantsOf = new Map(
      products.map((p) => [p.id, ((p.get("variants") as Variant[]) ?? []).map((v) => v.id)]),
    );
    // Staff changes to a marketplace seller's stock, for that seller's inbox.
    const sellerChanges = new Map<string, { label: string; after: number }[]>();
    const labelOf = (productId: string, variantId: string) => {
      const p = products.find((x) => x.id === productId);
      const v = ((p?.get("variants") as Variant[] | undefined) ?? []).find((x) => x.id === variantId);
      return [p?.get("name"), v?.label].filter((x) => typeof x === "string" && x).join(" ");
    };

    items.forEach((it, i) => {
      if (!variantsOf.get(it.productId)?.includes(it.variantId)) {
        throw new HttpsError("not-found", "Product or variant not found");
      }
      const before = (rows[i].get("quantity") as number | undefined) ?? 0;
      // "set" is a shelf count: units sold and waiting for pickup are on
      // the shelf but not for sale (catalog/reservations.ts).
      const reserved = rows[i].get("reserved") as number | undefined;
      const after = it.mode === "set" ? availableFromCount(it.value, reserved) : before + it.value;
      if (after < 0) throw new HttpsError("failed-precondition", "Stock can’t go below zero");
      if (after > MAX_QUANTITY) throw new HttpsError("invalid-argument", "Quantity too large");
      const sellerId = isZyppiStore(it.sellerId) ? null : it.sellerId!;
      if (sellerId && !scope && after !== before) {
        const list = sellerChanges.get(sellerId) ?? [];
        list.push({ label: labelOf(it.productId, it.variantId), after });
        sellerChanges.set(sellerId, list);
      }
      tx.set(
        rows[i].ref,
        {
          storeId: it.storeId,
          ...(sellerId ? { sellerId } : {}),
          variantId: it.variantId,
          productId: it.productId,
          quantity: after,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      tx.create(db.collection(MOVEMENTS).doc(), {
        storeId: it.storeId,
        sellerId,
        productId: it.productId,
        variantId: it.variantId,
        delta: after - before,
        before,
        after,
        reason,
        note: note || null,
        ...(it.mode === "set" ? { counted: it.value, reserved: Math.max(0, reserved ?? 0) } : {}),
        actorUid: actor.uid,
        actorEmail: actor.email,
        at: FieldValue.serverTimestamp(),
      });
    });
    if (scope || !("role" in actor)) return { updated: items.length };
    // One row per seller whose stock staff actually changed (§2.6). No push.
    for (const [sellerId, changes] of sellerChanges) {
      tx.create(
        db.collection(SELLERS).doc(sellerId).collection("inbox").doc(),
        sellerInboxRow("stock_changed", stockChangedText(changes), "", { rows: String(changes.length) }),
      );
    }
    writeAudit(
      actor,
      {
        action: "stock.adjust",
        target: INVENTORY,
        before: null,
        after: { reason, note: note || null, rows: items.length },
      },
      tx,
    );
    return { updated: items.length };
  });
}

/** The seller inbox row when Zyppi staff change a seller's stock. */
export function stockChangedText(changes: { label: string; after: number }[]) {
  const one = changes.length === 1 ? changes[0] : null;
  return {
    title: "Stock updated by Zyppi",
    body: one
      ? `${one.label || "A product"}: stock is now ${one.after}. See it in Products.`
      : `Zyppi updated the stock of ${changes.length} products. See them in Products.`,
  };
}

/** Inventory → adjust / stock import. Request: {items: StockItem[], reason, note?}. */
export const adminAdjustStock = onCall(async (request) =>
  adjustStock(requireRole(request, ["ops", "catalog"]), request.data ?? {}),
);
