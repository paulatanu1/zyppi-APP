import { beforeEach, describe, expect, it } from "vitest";
import {
  CATEGORY_REQUESTS,
  OWN_PRODUCTS_LIMIT,
  OWN_PRODUCTS_PER_DAY,
  PRODUCT_REQUESTS,
  adminMarkProductChecked,
  adminResolveCategoryRequest,
  adminTakeDownSellerProduct,
  istDay,
  istDayStart,
  ownProductsCounter,
  submitProduct,
} from "../../src/marketplace/product_requests";
import { db } from "../../src/shared/firebase";
import { resetData } from "./fixtures";

// Seller screen review, Add product (approved 2026-12-23): a new product
// from any approved seller is live at once and marked for staff to check.

const SELLER = "seller-own";

async function me(over: Record<string, unknown> = {}) {
  await db.doc(`sellers/${SELLER}`).set({
    status: "approved",
    shopName: "Test Shop",
    model: "subscription",
    fulfilment: "seller_shop",
    serviceAreaId: "area-1",
    ...over,
  });
  return { uid: "u-own", sellerId: SELLER, seller: await db.doc(`sellers/${SELLER}`).get() };
}

const peanuts = (over: Record<string, unknown> = {}) => ({
  name: "Roasted Peanuts",
  brand: "Sample Foods",
  categoryId: "c1",
  variants: [{ label: "200 g", mrpPaise: 4000, gtin: "8906004567391" }],
  listing: [{ sellerPricePaise: 3600, stock: 24 }],
  ...over,
});

beforeEach(async () => {
  await resetData();
  await db.doc("categories/c1").set({ name: "Snacks", parentId: null, sortOrder: 0 });
  await db.doc("categories/s1").set({ name: "Namkeen", parentId: "c1", sortOrder: 0 });
});

describe("seller's own new product", () => {
  it("goes live at once for an approved (not trusted) seller, marked for review", async () => {
    const r = await submitProduct(await me(), peanuts());
    expect(r.status).toBe("approved");
    const p = await db.doc(`products/${r.productId}`).get();
    expect(p.get("createdBySeller")).toBe(SELLER);
    expect(p.get("review")).toBe("pending");
    expect(p.get("isActive")).toBe(true);
    // The barcode now finds it for the next shop that scans.
    expect((await db.doc("barcodes/08906004567391").get()).get("productId")).toBe(r.productId);
  });

  it("a suggested sub-category waits for staff; the product sells under the category", async () => {
    const r = await submitProduct(await me(), peanuts({ suggestedSubcategory: "Peanuts" }));
    const p = await db.doc(`products/${r.productId}`).get();
    expect(p.get("categoryId")).toBe("c1");
    expect(p.get("subcategoryId") ?? null).toBeNull();
    const reqs = await db.collection(CATEGORY_REQUESTS).where("sellerId", "==", SELLER).get();
    expect(reqs.size).toBe(1);
    expect(reqs.docs[0].data()).toMatchObject({ name: "Peanuts", parentId: "c1", status: "pending", productId: r.productId });
    // Not created on its own.
    const subs = await db.collection("categories").where("name", "==", "Peanuts").get();
    expect(subs.empty).toBe(true);
  });

  it(`stops at ${OWN_PRODUCTS_PER_DAY} a day`, async () => {
    const now = new Date();
    await ownProductsCounter(SELLER).set({ day: istDay(now), count: OWN_PRODUCTS_PER_DAY - 1 });
    await submitProduct(await me(), peanuts(), now);
    await expect(
      submitProduct(await me(), peanuts({ variants: [{ label: "500 g", mrpPaise: 9000 }] }), now),
    ).rejects.toThrow(OWN_PRODUCTS_LIMIT);
  });

  it("parallel submits can't get past the cap", async () => {
    const now = new Date();
    await ownProductsCounter(SELLER).set({ day: istDay(now), count: OWN_PRODUCTS_PER_DAY - 2 });
    const seller = await me();
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map((i) => submitProduct(seller, peanuts({ name: `Peanuts ${i}`, variants: [{ label: `${i}00 g`, mrpPaise: 5000 + i }] }), now)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect((await ownProductsCounter(SELLER).get()).get("count")).toBe(OWN_PRODUCTS_PER_DAY);
  });

  it("yesterday's count doesn't carry over; edits don't use it up", async () => {
    const now = new Date();
    const yesterday = new Date(istDayStart(now).getTime() - 3600 * 1000);
    await ownProductsCounter(SELLER).set({ day: istDay(yesterday), count: OWN_PRODUCTS_PER_DAY });
    const r = await submitProduct(await me(), peanuts(), now);
    expect(r.status).toBe("approved");
    await submitProduct(await me(), peanuts({ productId: r.productId, name: "Salted Peanuts" }), now);
    expect((await ownProductsCounter(SELLER).get()).get("count")).toBe(1);
  });

  it("is marked in the product's own write, the audit log says seller, no 'approved' push", async () => {
    const r = await submitProduct(await me(), peanuts());
    const p = (await db.doc(`products/${r.productId}`).get()).data()!;
    expect(p).toMatchObject({ review: "pending", createdBySeller: SELLER, createdBySellerName: "Test Shop" });
    const logs = (await db.collection("auditLogs").where("target", "==", `products/${r.productId}`).get()).docs.map((d) => d.data());
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ action: "product.create", role: "seller", via: "seller_auto", actorUid: "u-own" });
    const inbox = await db.collection(`sellers/${SELLER}/inbox`).get();
    expect(inbox.docs.map((d) => d.get("kind"))).not.toContain("product_approved");
  });

  it("an edit of the seller's own product still waits unless trusted", async () => {
    const first = await submitProduct(await me(), peanuts());
    const r = await submitProduct(await me(), peanuts({ productId: first.productId, name: "Salted Peanuts" }));
    expect(r.status).toBe("pending");
  });
});

describe("istDayStart", () => {
  it("is midnight in India", () => {
    // 23 Dec 2026 01:00 IST = 22 Dec 19:30 UTC → day starts 22 Dec 18:30 UTC.
    expect(istDayStart(new Date("2026-12-22T19:30:00Z")).toISOString()).toBe("2026-12-22T18:30:00.000Z");
    expect(istDayStart(new Date("2026-12-22T17:00:00Z")).toISOString()).toBe("2026-12-21T18:30:00.000Z");
  });
});

const call = <T>(fn: unknown, data: Record<string, unknown>, role: string | null = "catalog") =>
  (fn as { run: (r: never) => Promise<T> }).run({
    auth: { uid: "staff-1", token: role ? { role } : {} },
    app: { appId: "test" },
    data,
    rawRequest: {},
  } as never);

describe("catalog staff on sellers' own products", () => {
  it("Mark checked: once, catalog only, audited", async () => {
    const r = await submitProduct(await me(), peanuts());
    await expect(call(adminMarkProductChecked, { productId: r.productId }, "support")).rejects.toThrow("Not authorized");
    await call(adminMarkProductChecked, { productId: r.productId });
    expect((await db.doc(`products/${r.productId}`).get()).get("review")).toBe("checked");
    await expect(call(adminMarkProductChecked, { productId: r.productId })).rejects.toThrow("Already checked");
    const actions = (await db.collection("auditLogs").get()).docs.map((d) => d.get("action"));
    expect(actions).toContain("product.checked");
  });

  it("Take down: hidden, every shop's listing off, seller told why", async () => {
    const r = await submitProduct(await me(), peanuts());
    const before = await db.collection("listings").where("productId", "==", r.productId).get();
    expect(before.docs.some((d) => d.get("isActive") === true)).toBe(true);
    await expect(call(adminTakeDownSellerProduct, { productId: r.productId, reason: "" })).rejects.toThrow("Tell the seller why");
    const res = await call<{ switchedOff: number }>(adminTakeDownSellerProduct, { productId: r.productId, reason: "Photo is not the product" });
    expect(res.switchedOff).toBe(before.docs.filter((d) => d.get("isActive") === true).length);
    const p = (await db.doc(`products/${r.productId}`).get()).data()!;
    expect(p).toMatchObject({ isActive: false, review: "taken_down", reviewNote: "Photo is not the product" });
    const after = await db.collection("listings").where("productId", "==", r.productId).where("isActive", "==", true).get();
    expect(after.empty).toBe(true);
    const inbox = await db.collection(`sellers/${SELLER}/inbox`).get();
    expect(inbox.docs.map((d) => d.get("kind"))).toContain("product_taken_down");
  });

  it("Take down refuses Zyppi's own products", async () => {
    await db.doc("products/master").set({ name: "Atta", categoryId: "c1", isActive: true, variants: [] });
    await expect(call(adminTakeDownSellerProduct, { productId: "master", reason: "Wrong" })).rejects.toThrow("Not a seller's product");
  });

  it("sub-category request: approve creates it (renamed) and moves the product", async () => {
    const r = await submitProduct(await me(), peanuts({ suggestedSubcategory: "Peanutz" }));
    const req = (await db.collection(CATEGORY_REQUESTS).get()).docs[0];
    const res = await call<{ subcategoryId: string }>(adminResolveCategoryRequest, { requestId: req.id, action: "approve", name: "Peanuts" });
    const sub = await db.doc(`categories/${res.subcategoryId}`).get();
    expect(sub.data()).toMatchObject({ name: "Peanuts", parentId: "c1" });
    expect((await db.doc(`products/${r.productId}`).get()).get("subcategoryId")).toBe(res.subcategoryId);
    expect((await req.ref.get()).get("status")).toBe("approved");
    await expect(call(adminResolveCategoryRequest, { requestId: req.id, action: "approve" })).rejects.toThrow("Already resolved");
  });

  it("sub-category request: an existing name is reused; refuse leaves the product alone", async () => {
    const a = await submitProduct(await me(), peanuts({ suggestedSubcategory: "namkeen" }));
    const b = await submitProduct(await me(), peanuts({ name: "Cashews", variants: [{ label: "100 g", mrpPaise: 12000 }], suggestedSubcategory: "Cashew" }));
    const reqs = (await db.collection(CATEGORY_REQUESTS).get()).docs;
    const ra = reqs.find((d) => d.get("productId") === a.productId)!;
    const rb = reqs.find((d) => d.get("productId") === b.productId)!;
    const res = await call<{ subcategoryId: string }>(adminResolveCategoryRequest, { requestId: ra.id, action: "approve" });
    expect(res.subcategoryId).toBe("s1");
    await call(adminResolveCategoryRequest, { requestId: rb.id, action: "reject", reason: "Use Dry Fruits" });
    expect((await db.doc(`products/${b.productId}`).get()).get("subcategoryId") ?? null).toBeNull();
    expect((await rb.ref.get()).get("status")).toBe("rejected");
  });
});
