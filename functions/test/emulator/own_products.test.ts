import { beforeEach, describe, expect, it } from "vitest";
import {
  CATEGORY_REQUESTS,
  OWN_PRODUCTS_LIMIT,
  OWN_PRODUCTS_PER_DAY,
  PRODUCT_REQUESTS,
  istDayStart,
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
    const b = db.batch();
    for (let i = 0; i < OWN_PRODUCTS_PER_DAY; i++) {
      b.set(db.collection(PRODUCT_REQUESTS).doc(), { sellerId: SELLER, at: now, status: "approved" });
    }
    await b.commit();
    await expect(submitProduct(await me(), peanuts(), now)).rejects.toThrow(OWN_PRODUCTS_LIMIT);
  });

  it("yesterday's products don't count", async () => {
    const now = new Date();
    const yesterday = new Date(istDayStart(now).getTime() - 3600 * 1000);
    const b = db.batch();
    for (let i = 0; i < OWN_PRODUCTS_PER_DAY; i++) {
      b.set(db.collection(PRODUCT_REQUESTS).doc(), { sellerId: SELLER, at: yesterday, status: "approved" });
    }
    await b.commit();
    const r = await submitProduct(await me(), peanuts(), now);
    expect(r.status).toBe("approved");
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
