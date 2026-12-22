import { FieldValue } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/https";
import { withoutOffClaims } from "../catalog/details";
import {
  BARCODES,
  BARCODE_LOOKUPS,
  PRODUCTS,
  type ProductInput,
  productProblems,
  readBrandField,
  readDetailsField,
  readGtinField,
} from "../catalog/model";
import { saveCategory } from "../catalog/categories";
import { DUPLICATE_BARCODE, categoryProblem, loadCategories, productHasGtin, saveProduct } from "../catalog/products";
import { writeAudit } from "../shared/audit";
import { db } from "../shared/firebase";
import { type Actor, requireRole } from "../shared/roles";
import { listOnApproval } from "./listings";
import { LISTINGS, SELLERS } from "./model";
import { notifySeller } from "./seller_notify";
import { requireSeller } from "./sellers";

/**
 * Sellers add or edit products through requests catalog staff review
 * (docs/MARKETPLACE.md → Seller app → Products): productRequests/{id}.
 * A new product from any approved seller goes live at once (seller screen
 * review, Add product, approved 2026-12-23), marked review: "pending" for
 * catalog staff to check later; at most [OWN_PRODUCTS_PER_DAY] a day.
 * Edits of a seller's own product go live at once only for trusted
 * sellers (sellers/{id}.trustedCatalog). Edits to Zyppi's master products
 * always wait for review.
 */
export const PRODUCT_REQUESTS = "productRequests";

/**
 * A suggested sub-category (seller screen review, "New sub-category"):
 * the product sells under the main category meanwhile; catalog staff
 * create, rename or refuse it.
 */
export const CATEGORY_REQUESTS = "categoryRequests";

/** New own products a seller can put live in a day (India time). */
export const OWN_PRODUCTS_PER_DAY = 20;

/** Midnight in India (UTC+5:30), as a UTC instant. */
export function istDayStart(now: Date): Date {
  const ist = 5.5 * 3600 * 1000;
  const d = new Date(now.getTime() + ist);
  d.setUTCHours(0, 0, 0, 0);
  return new Date(d.getTime() - ist);
}

/** A product photo the seller uploaded to its own public folder. */
export function sellerImageOk(url: unknown, sellerId: string): url is string {
  if (typeof url !== "string" || url.length > 2048) return false;
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      u.hostname === "firebasestorage.googleapis.com" &&
      decodeURIComponent(u.pathname).includes(`/o/sellers/${sellerId}/products/`)
    );
  } catch {
    return false;
  }
}

export interface ProductRequestInput {
  productId: string | null;
  product: ProductInput;
  /** The request's barcodes, for the duplicate checks and index. */
  gtins: string[];
  /**
   * A sub-category the seller couldn't find, under the chosen category.
   * Catalog staff create it when they approve (adminReviewProductRequest).
   * Null when the seller picked an existing one or none.
   */
  suggestedSubcategory: string | null;
  /**
   * Per pack size, in the request's variant order: the seller's own price
   * and starting stock, so the product goes on sale when approved. Null
   * entries (or none at all) mean the seller prices it later.
   */
  listing: { sellerPricePaise: number | null; stock: number | null }[];
}

/** A seller's price and stock per pack size, sent with a new product. */
export function readListingDraft(raw: unknown, variantCount: number): { listing: ProductRequestInput["listing"]; problems: string[] } {
  const rows = Array.isArray(raw) ? raw.slice(0, variantCount) : [];
  const problems: string[] = [];
  const listing = rows.map((r: Record<string, unknown>, i) => {
    const price = r?.sellerPricePaise == null || r.sellerPricePaise === "" ? null : Number(r.sellerPricePaise);
    const stock = r?.stock == null || r.stock === "" ? null : Number(r.stock);
    if (price != null && (!Number.isInteger(price) || price <= 0)) problems.push(`Pack ${i + 1}: enter a valid price`);
    if (stock != null && (!Number.isInteger(stock) || stock < 0 || stock > 100000)) problems.push(`Pack ${i + 1}: stock must be 0–100000`);
    return {
      sellerPricePaise: price != null && Number.isInteger(price) && price > 0 ? price : null,
      stock: stock != null && Number.isInteger(stock) && stock >= 0 && stock <= 100000 ? stock : null,
    };
  });
  return { listing, problems };
}

/** A seller's sub-category suggestion: 2–60 characters, spaces collapsed. */
export function readSuggestedSubcategory(raw: unknown): { name: string | null; problem: string | null } {
  if (typeof raw !== "string") return { name: null, problem: null };
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name) return { name: null, problem: null };
  if (name.length < 2 || name.length > 60) return { name: null, problem: "Sub-category name must be 2–60 characters" };
  return { name, problem: null };
}

export const BARCODE_PENDING = "BARCODE_PENDING";

/**
 * Reads what the seller app sent. Sellers don't price the master product:
 * each variant's catalog price is its MRP (Zyppi's own stock, if any, is
 * priced by catalog staff); the seller's price lives in their listing.
 */
export function readProductRequest(raw: Record<string, unknown>, sellerId: string): { input: ProductRequestInput; problems: string[] } {
  const variants = (Array.isArray(raw.variants) ? raw.variants : []).slice(0, 20).map((v: Record<string, unknown>) => {
    const gtin = readGtinField(v?.gtin);
    return {
      id: typeof v?.id === "string" ? v.id : null,
      label: typeof v?.label === "string" ? v.label.trim() : "",
      pricePaise: Number(v?.mrpPaise),
      mrpPaise: Number(v?.mrpPaise),
      // Firestore stores no undefined: leave the key out to keep the stored one.
      ...(gtin !== undefined ? { gtin } : {}),
    };
  });
  const { details, problems: detailProblems } = readDetailsField(raw.details);
  const brand = readBrandField(raw.brand);
  const product: ProductInput = {
    name: typeof raw.name === "string" ? raw.name.trim() : "",
    description: typeof raw.description === "string" ? raw.description.trim().slice(0, 2000) : "",
    categoryId: typeof raw.categoryId === "string" ? raw.categoryId : "",
    subcategoryId: typeof raw.subcategoryId === "string" && raw.subcategoryId ? raw.subcategoryId : null,
    imageUrl: raw.imageUrl == null || raw.imageUrl === "" ? null : (raw.imageUrl as string),
    isActive: true,
    variants,
    ...(brand !== undefined ? { brand } : {}),
    ...(details !== undefined ? { details } : {}),
  };
  const problems = [...productProblems(product), ...detailProblems];
  if (product.imageUrl && !sellerImageOk(product.imageUrl, sellerId)) problems.push("Upload the photo from the app");
  const productId = typeof raw.productId === "string" && /^[\w-]{1,128}$/.test(raw.productId) ? raw.productId : null;
  const gtins = [...new Set(variants.map((v) => v.gtin).filter((g): g is string => typeof g === "string"))];
  const suggestion = readSuggestedSubcategory(raw.suggestedSubcategory);
  if (suggestion.problem) problems.push(suggestion.problem);
  // A picked sub-category wins over a suggestion.
  const suggestedSubcategory = product.subcategoryId ? null : suggestion.name;
  const draft = readListingDraft(raw.listing, variants.length);
  problems.push(...draft.problems);
  // Price above MRP can't be sold: say so now rather than at approval.
  draft.listing.forEach((l, i) => {
    const mrp = variants[i]?.mrpPaise;
    if (l.sellerPricePaise != null && Number.isFinite(mrp) && l.sellerPricePaise > mrp) {
      problems.push(`Pack ${i + 1}: your price can't be above MRP`);
    }
  });
  return { input: { productId, product, gtins, suggestedSubcategory, listing: draft.listing }, problems };
}

/** Request: {productId?, name, description, categoryId, subcategoryId?, suggestedSubcategory?, imageUrl?, variants: [{id?, label, mrpPaise}]}. */
export const sellerSubmitProduct = onCall(async (request) => submitProduct(await requireSeller(request), request.data ?? {}));

/** The caller fields [submitProduct] needs (from requireSeller). */
export interface SubmittingSeller {
  uid: string;
  sellerId: string;
  seller: FirebaseFirestore.DocumentSnapshot;
}

export async function submitProduct(me: SubmittingSeller, data: Record<string, unknown>, now = new Date()) {
  const { input, problems } = readProductRequest(data, me.sellerId);
  const catProblem = categoryProblem(await loadCategories(), input.product.categoryId, input.product.subcategoryId);
  if (catProblem) problems.push(catProblem);
  if (problems.length) throw new HttpsError("invalid-argument", problems.join("; "));
  await assertBarcodesFree(input.gtins, input.productId);
  if (input.product.details !== undefined) {
    input.product.details = await confirmOffSource(input.product.details, input.gtins);
  }

  const isNew = !input.productId;
  let ownProduct = isNew;
  if (input.productId) {
    const p = await db.collection("products").doc(input.productId).get();
    if (!p.exists) throw new HttpsError("not-found", "Product not found");
    ownProduct = p.get("createdBySeller") === me.sellerId;
  }
  // New own products go live at once: a daily cap keeps a bad actor from
  // flooding the catalogue before staff look. A counter in a transaction,
  // so parallel calls can't get past it, and edits don't use it up.
  if (isNew) await takeOwnProductSlot(me.sellerId, now);
  const ref = db.collection(PRODUCT_REQUESTS).doc();
  await ref.create({
    sellerId: me.sellerId,
    sellerName: me.seller.get("shopName") ?? "",
    kind: input.productId ? "edit" : "new",
    productId: input.productId,
    payload: input.product,
    gtins: input.gtins,
    suggestedSubcategory: input.suggestedSubcategory,
    // Only a new product can be put on sale on approval.
    listing: input.productId ? [] : input.listing,
    status: "pending",
    submittedBy: me.uid,
    at: FieldValue.serverTimestamp(),
  });
  // Staff rights for this one step; the audit log records "seller".
  const auto: Actor = { uid: me.uid, role: "catalog", email: null, via: "seller_auto" };
  if (isNew) {
    // Live now under the chosen category; a suggested sub-category waits
    // for catalog staff in categoryRequests (never created automatically).
    const r = await applyRequest(auto, ref.id, "approve", OWN_PRODUCT_NOTE, {
      createSubcategory: false,
      onCreate: { review: "pending" },
      notify: false,
    });
    if (input.suggestedSubcategory) {
      await db.collection(CATEGORY_REQUESTS).add({
        sellerId: me.sellerId,
        sellerName: me.seller.get("shopName") ?? "",
        productId: r.productId,
        parentId: input.product.categoryId,
        name: input.suggestedSubcategory,
        status: "pending",
        at: FieldValue.serverTimestamp(),
      });
    }
    return { requestId: ref.id, status: "approved", productId: r.productId };
  }
  // Edits of the seller's own product: trusted sellers only.
  if (ownProduct && me.seller.get("trustedCatalog") === true && !input.suggestedSubcategory) {
    const r = await applyRequest(auto, ref.id, "approve", "Trusted seller (auto-approved)");
    return { requestId: ref.id, status: "approved", productId: r.productId };
  }
  return { requestId: ref.id, status: "pending" };
}

/** Shown by the seller app (lib translations key ownProductsLimit). */
export const OWN_PRODUCTS_LIMIT = "OWN_PRODUCTS_LIMIT";

/** reviewNote on a seller's own product that went live at once. */
export const OWN_PRODUCT_NOTE = "Seller's own product (live, Zyppi to check)";

/** "2026-12-23": the India calendar day of [now]. */
export function istDay(now: Date): string {
  return new Date(istDayStart(now).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

/** sellers/{id}/limits/ownProducts: {day, count}. */
export function ownProductsCounter(sellerId: string) {
  return db.collection(SELLERS).doc(sellerId).collection("limits").doc("ownProducts");
}

/** Counts one new own product for today, or throws when the day's cap is used. */
async function takeOwnProductSlot(sellerId: string, now: Date): Promise<void> {
  const ref = ownProductsCounter(sellerId);
  const day = istDay(now);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const count = snap.get("day") === day ? Number(snap.get("count") ?? 0) : 0;
    if (count >= OWN_PRODUCTS_PER_DAY) throw new HttpsError("resource-exhausted", OWN_PRODUCTS_LIMIT);
    tx.set(ref, { day, count: count + 1, at: FieldValue.serverTimestamp() });
  });
}

/**
 * Early, friendly duplicate check (the transactional reservation in
 * saveProduct is what actually guarantees uniqueness at approval).
 */
async function assertBarcodesFree(gtins: string[], productId: string | null): Promise<void> {
  for (const gtin of gtins) {
    const owner = (await db.collection(BARCODES).doc(gtin).get()).get("productId") as string | undefined;
    if (owner && owner !== productId) {
      const p = await db.collection(PRODUCTS).doc(owner).get();
      if (productHasGtin(p.data(), gtin)) {
        throw new HttpsError("already-exists", DUPLICATE_BARCODE, { gtin, productId: owner });
      }
    }
    const pending = await db
      .collection(PRODUCT_REQUESTS)
      .where("gtins", "array-contains", gtin)
      .where("status", "==", "pending")
      .limit(1)
      .get();
    if (!pending.empty) throw new HttpsError("already-exists", BARCODE_PENDING, { gtin });
  }
}

/**
 * Open Food Facts attribution is kept only when the server really looked
 * this barcode up (barcodeLookups cache); otherwise the fields count as
 * typed in, so nobody can pass their own text off as OFF data.
 */
async function confirmOffSource(details: ProductInput["details"], gtins: string[]): Promise<ProductInput["details"]> {
  if (!details?.source && !Object.values(details?.provenance ?? {}).some((p) => p !== "manual")) return details;
  for (const gtin of gtins) {
    const c = await db.collection(BARCODE_LOOKUPS).doc(gtin).get();
    if (c.get("status") === "found") return details;
  }
  return withoutOffClaims(details ?? null);
}

export interface ReviewOptions {
  /** Approve: create the seller's suggested sub-category (default true). */
  createSubcategory?: boolean;
  /** Approve, new product: extra fields set when it is created (same transaction). */
  onCreate?: Record<string, unknown>;
  /** Tell the seller (default true; not for their own product going live). */
  notify?: boolean;
  /** Approve: the name to create it under, when staff tidy the seller's wording. */
  subcategoryName?: string | null;
}

/**
 * The sub-category an approved request should use: an existing one with the
 * suggested name under the same category, else a new one. Null when there is
 * nothing to create.
 */
async function resolveSuggestedSubcategory(
  actor: Actor,
  payload: Record<string, unknown>,
  suggested: unknown,
  opts: ReviewOptions,
): Promise<string | null> {
  if (opts.createSubcategory === false || payload.subcategoryId) return null;
  const override = readSuggestedSubcategory(opts.subcategoryName);
  if (override.problem) throw new HttpsError("invalid-argument", override.problem);
  const name = override.name ?? readSuggestedSubcategory(suggested).name;
  const parentId = typeof payload.categoryId === "string" ? payload.categoryId : "";
  if (!name || !parentId) return null;
  const existing = (await loadCategories()).find(
    (c) => c.parentId === parentId && c.name.toLowerCase() === name.toLowerCase(),
  );
  if (existing) return existing.id;
  return (await saveCategory(actor, { name, parentId })).id;
}

async function applyRequest(
  actor: Actor,
  requestId: string,
  action: "approve" | "reject",
  reason: string,
  opts: ReviewOptions = {},
) {
  const ref = db.collection(PRODUCT_REQUESTS).doc(requestId);
  const req = await ref.get();
  if (!req.exists) throw new HttpsError("not-found", "Request not found");
  if (req.get("status") !== "pending") throw new HttpsError("failed-precondition", "Already reviewed");
  const sellerId = req.get("sellerId") as string;
  let productId = (req.get("productId") as string | null) ?? null;
  let createdSubcategoryId: string | null = null;
  let listedPacks = 0;
  let listingProblems: string[] = [];
  if (action === "approve") {
    const payload = { ...(req.get("payload") as Record<string, unknown>) };
    createdSubcategoryId = await resolveSuggestedSubcategory(actor, payload, req.get("suggestedSubcategory"), opts);
    if (createdSubcategoryId) payload.subcategoryId = createdSubcategoryId;
    // createdBySeller (and review, for a seller's own product) are written
    // in the product's own transaction: a crash can't leave it unmarked.
    const saved = await saveProduct(
      actor,
      { ...payload, ...(productId ? { id: productId } : {}) },
      { onCreate: { createdBySeller: sellerId, createdBySellerName: req.get("sellerName") ?? "", ...(opts.onCreate ?? {}) } },
    );
    productId = saved.id;
    const drafts = (req.get("listing") as ProductRequestInput["listing"] | undefined) ?? [];
    if (saved.created && drafts.some((l) => l.sellerPricePaise != null)) {
      // Variant ids are assigned on save, in the request's order.
      const variants = ((await db.collection("products").doc(productId).get()).get("variants") as { id: string }[] | undefined) ?? [];
      const r = await listOnApproval(
        sellerId,
        productId,
        drafts.flatMap((l, i) => (variants[i]?.id ? [{ variantId: variants[i].id, ...l }] : [])),
        req.get("submittedBy") as string,
      );
      listedPacks = r.listed;
      listingProblems = r.problems;
    }
  }
  await ref.update({
    status: action === "approve" ? "approved" : "rejected",
    productId,
    reviewNote: reason || null,
    ...(createdSubcategoryId ? { subcategoryId: createdSubcategoryId } : {}),
    ...(action === "approve" ? { listedPacks, listingProblems } : {}),
    reviewedBy: actor.uid,
    reviewedAt: FieldValue.serverTimestamp(),
  });
  if (opts.notify !== false) {
    await notifySeller(sellerId, "", action === "approve" ? "product_approved" : "product_rejected");
  }
  return { productId };
}

/** Catalog staff. Request: {requestId, action: approve|reject, reason?, createSubcategory?, subcategoryName?}. */
export const adminReviewProductRequest = onCall(async (request) => {
  const actor = requireRole(request, ["catalog"]);
  const action = request.data?.action;
  if (action !== "approve" && action !== "reject") throw new HttpsError("invalid-argument", "Invalid action");
  const reason = typeof request.data?.reason === "string" ? request.data.reason.trim().slice(0, 300) : "";
  if (action === "reject" && reason.length < 3) throw new HttpsError("invalid-argument", "Tell the seller why");
  return applyRequest(actor, String(request.data?.requestId ?? ""), action, reason, {
    createSubcategory: request.data?.createSubcategory !== false,
    subcategoryName: typeof request.data?.subcategoryName === "string" ? request.data.subcategoryName : null,
  });
});

/** Ops / catalog: let a seller's own products go live without review. Request: {sellerId, trusted}. */
export const adminSetSellerTrusted = onCall(async (request) => {
  const actor = requireRole(request, ["catalog"]);
  const ref = db.collection(SELLERS).doc(String(request.data?.sellerId ?? ""));
  if (!(await ref.get()).exists) throw new HttpsError("not-found", "Seller not found");
  const trusted = request.data?.trusted === true;
  await ref.update({ trustedCatalog: trusted });
  await writeAudit(actor, { action: "seller.trustedCatalog", target: ref.path, after: { trusted } });
  return { ok: true };
});

/** A seller's own product that went live at once: products/{id}.review. */
function sellerProduct(id: unknown) {
  if (typeof id !== "string" || !id || id.length > 128) throw new HttpsError("invalid-argument", "Invalid product");
  return db.collection(PRODUCTS).doc(id);
}

/** Catalog staff: a seller's own product looks right. Request: {productId}. */
export const adminMarkProductChecked = onCall(async (request) => {
  const actor = requireRole(request, ["catalog"]);
  const ref = sellerProduct(request.data?.productId);
  await db.runTransaction(async (tx) => {
    const p = await tx.get(ref);
    if (!p.exists) throw new HttpsError("not-found", "Product not found");
    if (p.get("review") !== "pending") throw new HttpsError("failed-precondition", "Already checked");
    tx.update(ref, { review: "checked", reviewedBy: actor.uid, reviewedAt: FieldValue.serverTimestamp() });
    writeAudit(actor, { action: "product.checked", target: ref.path, before: { review: "pending" }, after: { review: "checked" } }, tx);
  });
  return { ok: true };
});

/**
 * Catalog staff: a seller's own product is wrong (bad name, photo, wrong
 * item). Hidden from customers and every shop's listing of it switched
 * off (offers follow through onListingWritten); the barcode stays with
 * it so the same pack can't be re-added under a new name. The seller who
 * made it is told why. Request: {productId, reason}.
 */
export const adminTakeDownSellerProduct = onCall(async (request) => {
  const actor = requireRole(request, ["catalog"]);
  const ref = sellerProduct(request.data?.productId);
  const reason = typeof request.data?.reason === "string" ? request.data.reason.trim().slice(0, 300) : "";
  if (reason.length < 3) throw new HttpsError("invalid-argument", "Tell the seller why");
  const p = await ref.get();
  if (!p.exists) throw new HttpsError("not-found", "Product not found");
  const sellerId = p.get("createdBySeller") as string | undefined;
  if (!sellerId) throw new HttpsError("failed-precondition", "Not a seller's product: edit it in Products");
  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    tx.update(ref, {
      isActive: false,
      review: "taken_down",
      reviewNote: reason,
      reviewedBy: actor.uid,
      reviewedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    writeAudit(
      actor,
      {
        action: "product.takeDown",
        target: ref.path,
        before: { isActive: fresh.get("isActive") ?? null, review: fresh.get("review") ?? null },
        after: { isActive: false, review: "taken_down", reason },
      },
      tx,
    );
  });
  // Listings of this product (a few shops at most: it's new), in pages.
  let switchedOff = 0;
  for (;;) {
    const page = await db.collection(LISTINGS).where("productId", "==", ref.id).where("isActive", "==", true).limit(200).get();
    if (page.empty) break;
    const b = db.batch();
    page.docs.forEach((d) => b.update(d.ref, { isActive: false, updatedAt: FieldValue.serverTimestamp() }));
    await b.commit();
    switchedOff += page.size;
    if (page.size < 200) break;
  }
  await notifySeller(sellerId, "", "product_taken_down", { productId: ref.id, reason });
  return { ok: true, switchedOff };
});

/**
 * Catalog staff: a seller's suggested sub-category. Approve creates it (or
 * uses one with the same name under that category; staff may rename it)
 * and moves the seller's product into it. Refuse leaves the product in
 * its main category. Request: {requestId, action: approve|reject, name?, reason?}.
 */
export const adminResolveCategoryRequest = onCall(async (request) => {
  const actor = requireRole(request, ["catalog"]);
  const action = request.data?.action;
  if (action !== "approve" && action !== "reject") throw new HttpsError("invalid-argument", "Invalid action");
  const id = request.data?.requestId;
  if (typeof id !== "string" || !id || id.length > 128) throw new HttpsError("invalid-argument", "Invalid request");
  const ref = db.collection(CATEGORY_REQUESTS).doc(id);
  const req = await ref.get();
  if (!req.exists) throw new HttpsError("not-found", "Request not found");
  if (req.get("status") !== "pending") throw new HttpsError("failed-precondition", "Already resolved");
  const reason = typeof request.data?.reason === "string" ? request.data.reason.trim().slice(0, 300) : "";
  const sellerId = req.get("sellerId") as string;
  const parentId = req.get("parentId") as string;
  const productId = (req.get("productId") as string | null) ?? null;
  let subcategoryId: string | null = null;
  if (action === "approve") {
    const override = readSuggestedSubcategory(request.data?.name);
    if (override.problem) throw new HttpsError("invalid-argument", override.problem);
    const name = override.name ?? (req.get("name") as string);
    const cats = await loadCategories();
    if (!cats.some((c) => c.id === parentId && !c.parentId)) throw new HttpsError("failed-precondition", "Its category no longer exists");
    const existing = cats.find((c) => c.parentId === parentId && c.name.toLowerCase() === name.toLowerCase());
    subcategoryId = existing ? existing.id : (await saveCategory(actor, { name, parentId })).id;
    if (productId) {
      const p = db.collection(PRODUCTS).doc(productId);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(p);
        // Only if staff haven't moved it since.
        if (snap.exists && snap.get("categoryId") === parentId && !snap.get("subcategoryId")) {
          tx.update(p, { subcategoryId, updatedAt: FieldValue.serverTimestamp(), updatedBy: actor.uid });
          writeAudit(actor, { action: "product.update", target: p.path, before: { subcategoryId: null }, after: { subcategoryId } }, tx);
        }
      });
    }
  }
  await ref.update({
    status: action === "approve" ? "approved" : "rejected",
    subcategoryId,
    reviewNote: reason || null,
    reviewedBy: actor.uid,
    reviewedAt: FieldValue.serverTimestamp(),
  });
  await writeAudit(actor, { action: `categoryRequest.${action}`, target: ref.path, after: { subcategoryId, reason: reason || null } });
  await notifySeller(sellerId, "", action === "approve" ? "subcategory_added" : "subcategory_refused", productId ? { productId } : {});
  return { ok: true, subcategoryId };
});
