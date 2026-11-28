import { randomUUID } from "node:crypto";
import { FieldValue, type WriteBatch } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/https";
import { writeAudit } from "../shared/audit";
import { saveCategory } from "./categories";
import { db } from "../shared/firebase";
import { type Actor, requireRole } from "../shared/roles";
import {
  MAX_PRICE_PAISE,
  PRODUCTS,
  type ProductInput,
  type Variant,
  mergeVariants,
  productAuditView,
  productProblems,
} from "./model";
import { type CategoryRow, categoryProblem, loadCategories, productDoc } from "./products";

/** One spreadsheet row = one variant. Parsed and typed by the admin panel. */
export interface ImportRow {
  /** 1-based spreadsheet row, echoed back in the report. */
  row: number;
  /** Existing product to update; empty creates a new product. */
  productId?: string | null;
  /** Groups the rows of one new product (else the name groups them). */
  key?: string | null;
  name?: string | null;
  description?: string | null;
  /** Category / sub-category id or name. */
  category?: string | null;
  subcategory?: string | null;
  variant?: string | null;
  pricePaise?: number | null;
  mrpPaise?: number | null;
  imageUrl?: string | null;
  active?: boolean | null;
  /** Purchase (cost) price of this size; staff-only, kept in productCosts. */
  costPaise?: number | null;
}

export interface ImportOptions {
  /** Create categories / sub-categories named in the rows that don't exist yet. */
  createMissingCategories?: boolean;
}

/**
 * Purchase prices: products are public-read, so costs live in their own
 * staff-only collection, productCosts/{productId} = {variants: {variantId: paise}}.
 */
export const PRODUCT_COSTS = "productCosts";

export interface RowResult {
  row: number;
  status: "created" | "updated" | "error";
  productId?: string;
  message?: string;
}

export const MAX_IMPORT_ROWS = 300;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function groupKey(r: ImportRow) {
  const id = text(r.productId);
  return id
    ? `id:${id}`
    : text(r.key)
      ? `key:${text(r.key).toLowerCase()}`
      : `name:${text(r.name).toLowerCase()}|${text(r.category).toLowerCase()}`;
}

function firstText(group: ImportRow[], f: "category" | "subcategory") {
  return text(group.map((r) => r[f]).find((v) => text(v)));
}

/**
 * Categories (by name) and sub-categories (by parent name) the rows use but
 * that don't exist yet, in first-seen order. A category given by id is
 * never "missing". Pure, for the tests.
 */
export function planMissingCategories(cats: CategoryRow[], rows: ImportRow[]) {
  const groups = new Map<string, ImportRow[]>();
  for (const r of rows) groups.set(groupKey(r), [...(groups.get(groupKey(r)) ?? []), r]);
  const top: string[] = [];
  const subs: { parent: string; name: string }[] = [];
  for (const group of groups.values()) {
    const catRef = firstText(group, "category");
    if (!catRef) continue;
    const cat = findCategory(cats, catRef, null);
    if (!cat && !top.some((t) => same(t, catRef))) top.push(catRef);
    const subRef = firstText(group, "subcategory");
    if (!subRef) continue;
    const exists = cat ? findCategory(cats, subRef, cat.id) : undefined;
    const parent = cat?.name ?? catRef;
    if (!exists && !subs.some((s) => same(s.parent, parent) && same(s.name, subRef))) {
      subs.push({ parent, name: subRef });
    }
  }
  return { top, subs };
}

/** Creates the planned categories; returns their "Parent › Child" labels. */
async function createMissingCategories(actor: Actor, cats: CategoryRow[], rows: ImportRow[]) {
  const { top, subs } = planMissingCategories(cats, rows);
  const created: string[] = [];
  for (const name of top) {
    try {
      const { id } = await saveCategory(actor, { name });
      cats.push({ id, name, parentId: null });
      created.push(name);
    } catch {
      // Left missing: its rows fail with "Unknown category".
    }
  }
  for (const s of subs) {
    const parent = findCategory(cats, s.parent, null);
    if (!parent) continue;
    try {
      const { id } = await saveCategory(actor, { name: s.name, parentId: parent.id });
      cats.push({ id, name: s.name, parentId: parent.id });
      created.push(`${parent.name} › ${s.name}`);
    } catch {
      // Left missing: its rows fail with "Unknown sub-category".
    }
  }
  return created;
}

function findCategory(cats: CategoryRow[], ref: string, parentId: string | null) {
  const want = ref.trim().toLowerCase();
  return (
    cats.find((c) => c.id === ref && c.parentId === parentId) ??
    cats.find((c) => c.parentId === parentId && c.name.trim().toLowerCase() === want)
  );
}

/**
 * Creates or updates products from spreadsheet rows. Every row is checked;
 * a product with any bad row is skipped as a whole, the rest are written.
 * Updates keep variants that aren't in the sheet. Exported for the tests.
 */
export async function importProducts(actor: Actor, rows: unknown, options: ImportOptions = {}) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_IMPORT_ROWS) {
    throw new HttpsError("invalid-argument", `Send 1–${MAX_IMPORT_ROWS} rows per request`);
  }
  const input = rows as ImportRow[];
  const cats = await loadCategories();
  const createdCategories = options.createMissingCategories
    ? await createMissingCategories(actor, cats, input)
    : [];

  // Group rows into products.
  const groups = new Map<string, ImportRow[]>();
  for (const r of input) groups.set(groupKey(r), [...(groups.get(groupKey(r)) ?? []), r]);

  const existingIds = [...groups.keys()].filter((k) => k.startsWith("id:")).map((k) => k.slice(3));
  const existing = new Map(
    existingIds.length
      ? (await db.getAll(...existingIds.map((id) => db.collection(PRODUCTS).doc(id)))).map((s) => [s.id, s])
      : [],
  );

  const results: RowResult[] = [];
  const writes: {
    id: string;
    doc: Record<string, unknown>;
    before?: Record<string, unknown>;
    costs: Record<string, number>;
  }[] = [];

  for (const [key, group] of groups) {
    const fail = (message: string) =>
      group.forEach((r) => results.push({ row: r.row, status: "error", message }));
    const pick = (f: keyof ImportRow) => group.map((r) => r[f]).find((v) => v != null && v !== "");

    const productId = key.startsWith("id:") ? key.slice(3) : null;
    const snap = productId ? existing.get(productId) : undefined;
    if (productId && !snap?.exists) {
      fail(`No product with id ${productId}`);
      continue;
    }
    const before = snap?.data();

    // Category: from the sheet, else (updates) keep the current one.
    const catRef = text(pick("category"));
    const cat = catRef ? findCategory(cats, catRef, null) : undefined;
    if (catRef && !cat) {
      fail(`Unknown category “${catRef}”`);
      continue;
    }
    const categoryId = cat?.id ?? (before?.categoryId as string | undefined) ?? "";
    const subRef = text(pick("subcategory"));
    const sub = subRef ? findCategory(cats, subRef, categoryId) : undefined;
    if (subRef && !sub) {
      fail(`Unknown sub-category “${subRef}” under this category`);
      continue;
    }
    const subcategoryId =
      sub?.id ?? (cat && cat.id !== before?.categoryId ? null : ((before?.subcategoryId as string | null) ?? null));

    const variantRows = group.filter(
      (r) => text(r.variant) || r.pricePaise != null || r.mrpPaise != null,
    );
    const badCost = variantRows.find(
      (r) =>
        r.costPaise != null &&
        (!Number.isInteger(r.costPaise) || r.costPaise < 0 || r.costPaise > MAX_PRICE_PAISE),
    );
    if (badCost) {
      fail(`Purchase price on row ${badCost.row} isn’t a valid amount`);
      continue;
    }
    const variants = variantRows.map((r) => ({
        label: text(r.variant),
        pricePaise: Number(r.pricePaise),
        mrpPaise: Number(r.mrpPaise ?? r.pricePaise),
      }));

    const product: ProductInput = {
      name: text(pick("name")) || ((before?.name as string) ?? ""),
      description: text(pick("description")) || ((before?.description as string) ?? ""),
      categoryId,
      subcategoryId,
      imageUrl: text(pick("imageUrl")) || ((before?.imageUrl as string | null) ?? null),
      isActive: (pick("active") as boolean | undefined) ?? (before ? before.isActive !== false : true),
      variants: before && variants.length === 0 ? ((before.variants as Variant[]) ?? []) : variants,
      // Not in the sheet: keep the stored brand (and its search keywords).
      brand: typeof before?.brand === "string" ? before.brand : undefined,
    };
    const problems = [
      ...productProblems(product),
      ...(categoryId ? [categoryProblem(cats, categoryId, subcategoryId)].filter((p): p is string => !!p) : []),
    ];
    if (problems.length) {
      fail(problems.join("; "));
      continue;
    }

    const merged = mergeVariants((before?.variants as Variant[]) ?? [], product.variants, true);
    const id = productId ?? randomUUID();
    // mergeVariants keeps input order first, so row i ↔ merged[i].
    const costs: Record<string, number> = {};
    if (variants.length) {
      variantRows.forEach((r, i) => {
        if (r.costPaise != null) costs[merged[i].id] = r.costPaise;
      });
    }
    writes.push({ id, doc: productDoc(product, merged), before, costs });
    group.forEach((r) =>
      results.push({ row: r.row, status: before ? "updated" : "created", productId: id }),
    );
  }

  // ≤2 writes per product (product + its costs); batches of 200 products.
  for (let i = 0; i < writes.length; i += 200) {
    const batch: WriteBatch = db.batch();
    for (const w of writes.slice(i, i + 200)) {
      if (Object.keys(w.costs).length) {
        batch.set(
          db.collection(PRODUCT_COSTS).doc(w.id),
          { variants: w.costs, updatedAt: FieldValue.serverTimestamp(), updatedBy: actor.uid },
          { merge: true },
        );
      }
      batch.set(
        db.collection(PRODUCTS).doc(w.id),
        {
          ...w.doc,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: actor.uid,
          ...(w.before ? {} : { createdAt: FieldValue.serverTimestamp() }),
        },
        { merge: true },
      );
    }
    await batch.commit();
  }

  const created = writes.filter((w) => !w.before).length;
  const updated = writes.length - created;
  const failedRows = results.filter((r) => r.status === "error").length;
  if (writes.length) {
    await writeAudit(actor, {
      action: "product.import",
      target: PRODUCTS,
      before: null,
      after: {
        created,
        updated,
        failedRows,
        createdCategories,
        sample: writes.slice(0, 5).map((w) => productAuditView(w.doc)?.name),
      },
    });
  }
  results.sort((a, b) => a.row - b.row);
  return { created, updated, failedRows, createdCategories, results };
}

/**
 * Catalog → Products → Import.
 * Request: {rows: ImportRow[] (≤ 300), createMissingCategories?: boolean}.
 */
export const adminImportProducts = onCall({ timeoutSeconds: 120 }, async (request) =>
  importProducts(requireRole(request, ["catalog"]), request.data?.rows, {
    createMissingCategories: request.data?.createMissingCategories === true,
  }),
);
