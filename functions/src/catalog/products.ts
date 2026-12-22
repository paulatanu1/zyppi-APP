import { randomUUID } from "node:crypto";
import { type DocumentSnapshot, FieldValue, type Transaction } from "firebase-admin/firestore";
import { onDocumentWritten } from "firebase-functions/firestore";
import { LISTINGS } from "../marketplace/model";
import { rebuildProductOffers } from "../marketplace/offers_sync";
import { HttpsError, onCall } from "firebase-functions/https";
import { writeAudit } from "../shared/audit";
import { db } from "../shared/firebase";
import { productKeywords } from "../shared/keywords";
import { type Actor, requireRole } from "../shared/roles";
import {
  BARCODES,
  CATEGORIES,
  PRODUCTS,
  type ProductInput,
  type Variant,
  assertProduct,
  mergeVariants,
  productAuditView,
  readBrandField,
  readDetailsField,
  readGtinField,
} from "./model";
import { INVENTORY } from "./inventory";

/** Bumping its epoch makes every app re-download the catalog. */
const CATALOG_SYNC_DOC = "config/catalogSync";

export interface CategoryRow {
  id: string;
  name: string;
  parentId: string | null;
}

export async function loadCategories(): Promise<CategoryRow[]> {
  const snap = await db.collection(CATEGORIES).get();
  return snap.docs.map((d) => ({
    id: d.id,
    name: (d.get("name") as string) ?? "",
    parentId: (d.get("parentId") as string | null | undefined) ?? null,
  }));
}

/** Category must be top level; the sub-category (if any) must sit under it. */
export function categoryProblem(
  cats: CategoryRow[],
  categoryId: string,
  subcategoryId: string | null,
): string | null {
  const cat = cats.find((c) => c.id === categoryId);
  if (!cat) return "Category not found";
  if (cat.parentId) return "Pick a top-level category (the sub-category goes separately)";
  if (subcategoryId) {
    const sub = cats.find((c) => c.id === subcategoryId);
    if (!sub) return "Sub-category not found";
    if (sub.parentId !== categoryId) return "That sub-category belongs to another category";
  }
  return null;
}

/** Brand words searchable like the name ("amul" finds Amul Taaza). */
export function brandWords(brand: unknown): string[] {
  if (typeof brand !== "string") return [];
  return brand
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

/**
 * The stored product document (search fields derived here, once). brand /
 * details are written only when the input has them (merge keeps the rest).
 */
export function productDoc(p: ProductInput, variants: Variant[]) {
  const name = p.name.trim();
  return {
    name,
    description: p.description.trim(),
    categoryId: p.categoryId,
    subcategoryId: p.subcategoryId || null,
    imageUrl: p.imageUrl || null,
    isActive: p.isActive,
    variants,
    variantIds: variants.map((v) => v.id),
    keywords: productKeywords(name, brandWords(p.brand)),
    ...(p.brand !== undefined ? { brand: p.brand } : {}),
    ...(p.details !== undefined ? { details: p.details } : {}),
  };
}

/**
 * Barcode reservations to add (or re-point to another variant) and release
 * when a product's variants change. Pure, for the tests.
 */
export function planBarcodeChanges(
  before: Pick<Variant, "id" | "gtin">[],
  after: Pick<Variant, "id" | "gtin">[],
): { add: { gtin: string; variantId: string }[]; remove: string[] } {
  const was = new Map(before.filter((v) => v.gtin).map((v) => [v.gtin!, v.id]));
  const now = new Map(after.filter((v) => v.gtin).map((v) => [v.gtin!, v.id]));
  const add = [...now].filter(([g, id]) => was.get(g) !== id).map(([gtin, variantId]) => ({ gtin, variantId }));
  const remove = [...was.keys()].filter((g) => !now.has(g));
  return { add, remove };
}

export const DUPLICATE_BARCODE = "DUPLICATE_BARCODE";

/** True if `data` (another product) still carries `gtin` on a variant. */
export function productHasGtin(data: Record<string, unknown> | undefined, gtin: string): boolean {
  const variants = Array.isArray(data?.variants) ? (data!.variants as Partial<Variant>[]) : [];
  return variants.some((v) => v?.gtin === gtin);
}

function readInput(raw: Record<string, unknown>): ProductInput {
  const variants = Array.isArray(raw.variants) ? raw.variants : [];
  const { details, problems } = readDetailsField(raw.details);
  if (problems.length) throw new HttpsError("invalid-argument", problems.join("; "));
  return {
    brand: readBrandField(raw.brand),
    details,
    name: typeof raw.name === "string" ? raw.name : "",
    description: typeof raw.description === "string" ? raw.description : "",
    categoryId: typeof raw.categoryId === "string" ? raw.categoryId : "",
    subcategoryId: typeof raw.subcategoryId === "string" && raw.subcategoryId ? raw.subcategoryId : null,
    imageUrl: typeof raw.imageUrl === "string" && raw.imageUrl ? raw.imageUrl : null,
    isActive: raw.isActive !== false,
    variants: variants.map((v: Record<string, unknown>) => ({
      id: typeof v?.id === "string" ? v.id : null,
      label: typeof v?.label === "string" ? v.label : "",
      pricePaise: Number(v?.pricePaise),
      mrpPaise: Number(v?.mrpPaise),
      gtin: readGtinField(v?.gtin),
    })),
  };
}

/** Create (no id) or update a product. Exported for the emulator tests. */
export async function saveProduct(
  actor: Actor,
  raw: Record<string, unknown>,
  /** Extra fields written only when the product is created, in the same transaction. */
  opts: { onCreate?: Record<string, unknown> } = {},
): Promise<{ id: string; created: boolean }> {
  const input = readInput(raw);
  assertProduct(input);
  const problem = categoryProblem(await loadCategories(), input.categoryId, input.subcategoryId);
  if (problem) throw new HttpsError("invalid-argument", problem);

  const id = typeof raw.id === "string" && raw.id ? raw.id : null;
  const ref = id ? db.collection(PRODUCTS).doc(id) : db.collection(PRODUCTS).doc(randomUUID());
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (id && !snap.exists) throw new HttpsError("not-found", "Product not found");
    const before = snap.data();
    const variants = mergeVariants((before?.variants as Variant[]) ?? [], input.variants);

    // Barcode uniqueness: reservations are read (and so locked) in this
    // transaction; a concurrent save of the same GTIN retries and fails.
    const plan = planBarcodeChanges((before?.variants as Variant[]) ?? [], variants);
    const addRefs = plan.add.map((a) => db.collection(BARCODES).doc(a.gtin));
    const removeRefs = plan.remove.map((g) => db.collection(BARCODES).doc(g));
    const addSnaps = addRefs.length ? await tx.getAll(...addRefs) : [];
    const removeSnaps = removeRefs.length ? await tx.getAll(...removeRefs) : [];
    const owners = addSnaps.map((s) => s.get("productId") as string | undefined);
    const otherIds = [...new Set(owners.filter((o): o is string => !!o && o !== ref.id))];
    const otherSnaps = otherIds.length ? await tx.getAll(...otherIds.map((o) => db.collection(PRODUCTS).doc(o))) : [];
    const others = new Map(otherSnaps.map((s) => [s.id, s.data()]));
    plan.add.forEach((a, i) => {
      const owner = owners[i];
      if (owner && owner !== ref.id && productHasGtin(others.get(owner), a.gtin)) {
        throw new HttpsError("already-exists", DUPLICATE_BARCODE, { gtin: a.gtin, productId: owner });
      }
    });

    const doc = {
      ...productDoc(input, variants),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: actor.uid,
      ...(before ? {} : { createdAt: FieldValue.serverTimestamp(), ...(opts.onCreate ?? {}) }),
    };
    tx.set(ref, doc, { merge: true });
    plan.add.forEach((a, i) => {
      const reservation = { productId: ref.id, variantId: a.variantId, updatedAt: FieldValue.serverTimestamp() };
      // create() where nothing was there: a racing writer can't slip in.
      if (addSnaps[i].exists) tx.set(addRefs[i], reservation);
      else tx.create(addRefs[i], reservation);
    });
    removeSnaps.forEach((s, i) => {
      if (s.get("productId") === ref.id) tx.delete(removeRefs[i]);
    });
    writeAudit(
      actor,
      {
        action: before ? "product.update" : "product.create",
        target: `${PRODUCTS}/${ref.id}`,
        before: productAuditView(before),
        after: productAuditView(doc),
      },
      tx,
    );
    return { id: ref.id, created: !before };
  });
}

/** Catalog → Products → Save. Request: product fields (+ id to update). */
export const adminSaveProduct = onCall(async (request) => {
  const actor = requireRole(request, ["catalog"]);
  return saveProduct(actor, (request.data ?? {}) as Record<string, unknown>);
});

/**
 * Deletes a product for good. Refused while stores still hold its stock
 * (on the shelf or sold and awaiting pickup) or sellers list it: hiding
 * (isActive = false) is the way out of the app then. Removes its empty
 * stock rows and barcode reservations; offers go with the product
 * (onProductWritten). Bumps config/catalogSync.epoch because a deleted doc
 * never shows up in the apps' updatedAt delta sync.
 */
export async function deleteProduct(actor: Actor, id: string): Promise<{ ok: true }> {
  const ref = db.collection(PRODUCTS).doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Product not found");
    const before = snap.data()!;
    const variants = ((before.variants as Variant[] | undefined) ?? []).filter((v) => v?.id);
    const variantIds = variants.map((v) => v.id);

    // Stock rows by variant (older rows have no productId).
    const stock = [];
    for (let i = 0; i < variantIds.length; i += 30) {
      const q = db.collection(INVENTORY).where("variantId", "in", variantIds.slice(i, i + 30));
      stock.push(...(await tx.get(q)).docs);
    }
    const listings = await tx.get(db.collection(LISTINGS).where("productId", "==", id).limit(50));
    const gtins = [...new Set(variants.map((v) => v.gtin).filter((g): g is string => !!g))];
    const barcodeSnaps = gtins.length ? await tx.getAll(...gtins.map((g) => db.collection(BARCODES).doc(g))) : [];

    const onShelf = await stockByStore(tx, stock, "quantity");
    if (onShelf.total > 0) {
      throw new HttpsError(
        "failed-precondition",
        `Still has ${onShelf.total} in stock (${onShelf.where}). Set it to 0 in Inventory for each store, or hide it instead`,
      );
    }
    const reserved = await stockByStore(tx, stock, "reserved");
    if (reserved.total > 0) {
      throw new HttpsError(
        "failed-precondition",
        `${reserved.total} sold unit(s) are waiting for pickup (${reserved.where}). Try again after delivery, or hide it instead`,
      );
    }
    if (!listings.empty) {
      const sellers = new Set(listings.docs.map((d) => d.get("sellerId"))).size;
      throw new HttpsError(
        "failed-precondition",
        `Listed by ${sellers} seller(s). Hide it instead so their listings stay intact`,
      );
    }

    tx.delete(ref);
    stock.forEach((d) => tx.delete(d.ref));
    barcodeSnaps.forEach((s) => {
      if (s.get("productId") === id) tx.delete(s.ref);
    });
    tx.set(db.doc(CATALOG_SYNC_DOC), { epoch: FieldValue.increment(1) }, { merge: true });
    writeAudit(
      actor,
      { action: "product.delete", target: `${PRODUCTS}/${id}`, before: productAuditView(before), after: null },
      tx,
    );
    return { ok: true as const };
  });
}

/** Units per store ("Zyppi Chelyama Dark Store 95, The Test Shop 10"), largest first. */
async function stockByStore(
  tx: Transaction,
  rows: DocumentSnapshot[],
  field: "quantity" | "reserved",
): Promise<{ total: number; where: string }> {
  const byStore = new Map<string, number>();
  for (const d of rows) {
    const n = Math.max(0, Number(d.get(field)) || 0);
    const store = String(d.get("storeId") ?? "");
    if (n > 0) byStore.set(store, (byStore.get(store) ?? 0) + n);
  }
  const total = [...byStore.values()].reduce((a, b) => a + b, 0);
  if (!total) return { total, where: "" };
  const ids = [...byStore.keys()];
  const snaps = await tx.getAll(...ids.map((id) => db.collection("stores").doc(id || "-")));
  const name = new Map(snaps.map((s, i) => [ids[i], (s.get("name") as string | undefined) ?? (ids[i] || "unknown store")]));
  const where = [...byStore]
    .sort((a, b) => b[1] - a[1])
    .map(([id, n]) => `${name.get(id)} ${n}`)
    .join(", ");
  return { total, where };
}

/** Catalog → Products → Delete. Request: {id}. */
export const adminDeleteProduct = onCall(async (request) => {
  const id = request.data?.id;
  if (typeof id !== "string" || !id) throw new HttpsError("invalid-argument", "Invalid id");
  return deleteProduct(requireRole(request, ["catalog"]), id);
});

/**
 * Safety net for edits made outside the admin callables (console, seed,
 * scripts): keeps `keywords` (app search) and `variantIds` in step with the
 * name and variants. Writes only when they differ, so it never loops.
 */
export const onProductWritten = onDocumentWritten(`${PRODUCTS}/{productId}`, async (event) => {
  const before = event.data?.before;
  const after = event.data?.after;
  // Marketplace offers follow the product's prices, MRPs and active flag
  // (Zyppi's own offers are priced from the variants). The offers rebuild
  // writes areaBest/rank back here, which changes neither, so it settles.
  if (offersDependOnChange(before?.data(), after?.data())) {
    await rebuildProductOffers(event.params.productId);
  }
  if (!after?.exists) return;
  const patch = searchFieldsPatch(after.data()!);
  if (patch) await after.ref.update(patch);
});

/** Variants (price, MRP, ids) or isActive changed, or the product came / went. */
export function offersDependOnChange(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): boolean {
  if (!before || !after) return before !== after;
  return (
    before.isActive !== after.isActive ||
    JSON.stringify(before.variants ?? null) !== JSON.stringify(after.variants ?? null)
  );
}

/** The keywords / variantIds fix-up for a product, or null if in step. */
export function searchFieldsPatch(
  data: Record<string, unknown>,
): { keywords: string[]; variantIds: string[] } | null {
  const name = typeof data.name === "string" ? data.name : "";
  const variants = Array.isArray(data.variants) ? (data.variants as Partial<Variant>[]) : [];
  const keywords = productKeywords(name, brandWords(data.brand));
  const variantIds = variants.map((v) => v?.id).filter((x): x is string => typeof x === "string");
  if (sameList(data.keywords, keywords) && sameList(data.variantIds, variantIds)) return null;
  return { keywords, variantIds };
}

function sameList(a: unknown, b: string[]): boolean {
  return Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);
}
