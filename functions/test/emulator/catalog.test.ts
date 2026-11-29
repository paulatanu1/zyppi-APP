import { beforeEach, describe, expect, it } from "vitest";
import { deleteCategory, reorderCategories, saveCategory } from "../../src/catalog/categories";
import { importProducts } from "../../src/catalog/import";
import { adjustStock } from "../../src/catalog/inventory";
import { deleteProduct, saveProduct } from "../../src/catalog/products";
import { rebuildProductOffers } from "../../src/marketplace/offers_sync";
import { db } from "../../src/shared/firebase";
import type { Actor } from "../../src/shared/roles";
import { STORE_A, STORE_B, resetData } from "./fixtures";

const riya: Actor = { uid: "riya", role: "catalog", email: "riya@zyppi.test" };

const product = (over: Record<string, unknown> = {}) => ({
  name: "Amul Butter",
  description: "Salted",
  categoryId: "c1",
  subcategoryId: null,
  imageUrl: null,
  isActive: true,
  variants: [
    { label: "100 g", pricePaise: 5600, mrpPaise: 6000 },
    { label: "500 g", pricePaise: 27500, mrpPaise: 29000 },
  ],
  ...over,
});

const audits = async (action: string) =>
  (await db.collection("auditLogs").where("action", "==", action).get()).docs.map((d) => d.data());

beforeEach(async () => {
  await resetData();
  const b = db.batch();
  b.set(db.doc("categories/c1"), { name: "Dairy", parentId: null, sortOrder: 0 });
  b.set(db.doc("categories/c2"), { name: "Fruits", parentId: null, sortOrder: 1 });
  b.set(db.doc("categories/s1"), { name: "Butter & Cheese", parentId: "c1", sortOrder: 0 });
  b.set(db.doc("categories/s2"), { name: "Milk", parentId: "c1", sortOrder: 1 });
  await b.commit();
});

describe("saveProduct", () => {
  it("creates with search keywords, variant ids and an audit row", async () => {
    const { id, created } = await saveProduct(riya, product({ subcategoryId: "s1" }));
    expect(created).toBe(true);
    const doc = (await db.doc(`products/${id}`).get()).data()!;
    expect(doc.keywords).toEqual(expect.arrayContaining(["am", "amul b", "but"]));
    expect(doc.variantIds).toEqual(doc.variants.map((v: { id: string }) => v.id));
    expect(doc).toMatchObject({ subcategoryId: "s1", updatedBy: "riya", isActive: true });
    expect(await audits("product.create")).toHaveLength(1);
  });

  it("keeps variant ids on update so stock and carts stay linked", async () => {
    const { id } = await saveProduct(riya, product());
    const before = (await db.doc(`products/${id}`).get()).get("variants");
    await saveProduct(riya, {
      ...product({ name: "Amul Butter (Salted)" }),
      id,
      variants: [
        { id: before[1].id, label: "500 g", pricePaise: 26500, mrpPaise: 29000 },
        { label: "100 G", pricePaise: 5500, mrpPaise: 6000 },
      ],
    });
    const after = (await db.doc(`products/${id}`).get()).data()!;
    expect(after.variants.map((v: { id: string }) => v.id)).toEqual([before[1].id, before[0].id]);
    expect(after.keywords).toContain("salted");
    expect(await audits("product.update")).toHaveLength(1);
  });

  it("refuses bad prices and mismatched categories", async () => {
    await expect(
      saveProduct(riya, product({ variants: [{ label: "1", pricePaise: 900, mrpPaise: 800 }] })),
    ).rejects.toThrow("MRP can’t be below the selling price");
    await expect(saveProduct(riya, product({ categoryId: "c2", subcategoryId: "s1" }))).rejects.toThrow(
      "another category",
    );
    await expect(saveProduct(riya, { ...product(), id: "missing" })).rejects.toThrow(
      "Product not found",
    );
  });
});

describe("categories", () => {
  it("creates sub-categories at the end and blocks a third level", async () => {
    const { id } = await saveCategory(riya, { name: "Ghee", parentId: "c1", colorHex: "53B175" });
    const doc = (await db.doc(`categories/${id}`).get()).data()!;
    expect(doc).toMatchObject({ sortOrder: 2, colorHex: "FF53B175", parentId: "c1" });
    // No colour given (catalog import): defaults on create, kept on update.
    const { id: plain } = await saveCategory(riya, { name: "Paneer", parentId: "c1" });
    const plainDoc = async () => (await db.collection("categories").doc(plain).get()).data();
    expect(await plainDoc()).toMatchObject({ colorHex: "FFF0EEE9", borderColorHex: "FFE4E1DA" });
    await saveCategory(riya, { id: plain, name: "Paneer", parentId: "c1", colorHex: "53B175" });
    await saveCategory(riya, { id: plain, name: "Paneer & Cheese", parentId: "c1" });
    expect(await plainDoc()).toMatchObject({ name: "Paneer & Cheese", colorHex: "FF53B175" });
    await expect(saveCategory(riya, { name: "Deep", parentId: "s1" })).rejects.toThrow(
      "Sub-categories can’t have children",
    );
    await expect(saveCategory(riya, { name: "milk", parentId: "c1" })).rejects.toThrow(
      "already exists",
    );
    await expect(saveCategory(riya, { id: "c1", name: "Dairy", parentId: "c2" })).rejects.toThrow(
      "has sub-categories",
    );
  });

  it("deletes only unused categories", async () => {
    await expect(deleteCategory(riya, "c1")).rejects.toThrow("sub-categories first");
    await saveProduct(riya, product({ subcategoryId: "s2" }));
    await expect(deleteCategory(riya, "s2")).rejects.toThrow("Products still use");
    await deleteCategory(riya, "s1");
    expect((await db.doc("categories/s1").get()).exists).toBe(false);
  });

  it("reorders one level and rejects a stale list", async () => {
    await reorderCategories(riya, "c1", ["s2", "s1"]);
    expect((await db.doc("categories/s2").get()).get("sortOrder")).toBe(0);
    await expect(reorderCategories(riya, "c1", ["s2"])).rejects.toThrow("list changed");
  });
});

describe("adjustStock", () => {
  it("adds and sets stock and records each movement", async () => {
    await adjustStock(riya, {
      reason: "restock",
      note: "Morning delivery",
      items: [
        { storeId: STORE_A, productId: "p-milk", variantId: "v-milk", mode: "add", value: 7 },
        { storeId: STORE_A, productId: "p-rice", variantId: "v-rice", mode: "set", value: 2 },
      ],
    });
    expect((await db.doc(`inventory/${STORE_A}_v-milk`).get()).get("quantity")).toBe(10);
    expect((await db.doc(`inventory/${STORE_A}_v-rice`).get()).get("quantity")).toBe(2);
    const moves = (await db.collection("inventoryMovements").get()).docs.map((d) => d.data());
    expect(moves).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ variantId: "v-milk", before: 3, after: 10, delta: 7, reason: "restock" }),
        expect.objectContaining({ variantId: "v-rice", before: 10, after: 2, delta: -8 }),
      ]),
    );
  });

  it("a shelf count leaves out units sold and waiting for pickup", async () => {
    await db.doc(`inventory/${STORE_A}_v-rice`).update({ quantity: 4, reserved: 3 });
    const row = { storeId: STORE_A, productId: "p-rice", variantId: "v-rice", mode: "set", value: 7 };
    await adjustStock(riya, { reason: "count", items: [row] });
    // 7 on the shelf, 3 of them belong to open orders: 4 sellable, not 7.
    expect((await db.doc(`inventory/${STORE_A}_v-rice`).get()).get("quantity")).toBe(4);
    const moves = (await db.collection("inventoryMovements").where("reason", "==", "count").get()).docs;
    expect(moves[0].data()).toMatchObject({ counted: 7, reserved: 3, before: 4, after: 4 });
  });

  it("never goes below zero and checks the variant belongs to the product", async () => {
    const row = { storeId: STORE_A, productId: "p-milk", variantId: "v-milk", mode: "add", value: -4 };
    await expect(adjustStock(riya, { reason: "damage", items: [row] })).rejects.toThrow(
      "below zero",
    );
    await expect(
      adjustStock(riya, { reason: "count", items: [{ ...row, productId: "p-rice", mode: "set", value: 1 }] }),
    ).rejects.toThrow("Product or variant not found");
    await expect(adjustStock(riya, { reason: "because", items: [row] })).rejects.toThrow("Pick a reason");
    expect((await db.doc(`inventory/${STORE_A}_v-milk`).get()).get("quantity")).toBe(3);
  });
});

describe("importProducts", () => {
  it("creates products grouped by key, resolving categories by name", async () => {
    const out = await importProducts(riya, [
      { row: 2, key: "ghee", name: "Amul Ghee", category: "dairy", subcategory: "Butter & cheese", variant: "500 ml", pricePaise: 32000, mrpPaise: 34000 },
      { row: 3, key: "ghee", variant: "1 L", pricePaise: 62000, mrpPaise: 65000 },
      { row: 4, name: "Banana", category: "Fruits", variant: "6 pcs", pricePaise: 4800 },
    ]);
    expect(out).toMatchObject({ created: 2, updated: 0, failedRows: 0 });
    const ghee = (await db.doc(`products/${out.results[0].productId}`).get()).data()!;
    expect(ghee).toMatchObject({ name: "Amul Ghee", categoryId: "c1", subcategoryId: "s1" });
    expect(ghee.variants.map((v: { label: string }) => v.label)).toEqual(["500 ml", "1 L"]);
    const banana = (await db.doc(`products/${out.results[2].productId}`).get()).data()!;
    expect(banana.variants[0].mrpPaise).toBe(4800); // MRP defaults to price
    expect(await audits("product.import")).toHaveLength(1);
  });

  it("updates by id, keeps unlisted variants and skips only the bad product", async () => {
    const { id } = await saveProduct(riya, product());
    const out = await importProducts(riya, [
      { row: 2, productId: id, variant: "100 g", pricePaise: 5000, mrpPaise: 6000 },
      { row: 3, name: "Bad", category: "Nope", variant: "1", pricePaise: 100 },
      { row: 4, name: "Cheap", category: "Dairy", variant: "1", pricePaise: 200, mrpPaise: 100 },
    ]);
    expect(out).toMatchObject({ created: 0, updated: 1, failedRows: 2 });
    expect(out.results[1].message).toBe("Unknown category “Nope”");
    expect(out.results[2].message).toContain("MRP can’t be below");
    const doc = (await db.doc(`products/${id}`).get()).data()!;
    expect(doc.name).toBe("Amul Butter");
    expect(doc.variants).toHaveLength(2);
    expect(doc.variants.find((v: { label: string }) => v.label === "100 g").pricePaise).toBe(5000);
  });

  it("creates missing categories and keeps purchase prices out of the product", async () => {
    const out = await importProducts(
      riya,
      [
        { row: 2, key: "soap", name: "Bath Soap", category: "Personal Care", subcategory: "Bath & Handwash", variant: "1 pc", pricePaise: 4000, mrpPaise: 4500, costPaise: 3500 },
        { row: 3, key: "soap", variant: "4 pcs", pricePaise: 15000, mrpPaise: 16000 },
        { row: 4, name: "Milk Powder", category: "dairy", subcategory: "Milk Powder", variant: "500 g", pricePaise: 20000, costPaise: 19000 },
        // Fails its checks, so "Toys" must not be created empty.
        { row: 5, name: "Bad Toy", category: "Toys", variant: "1", pricePaise: 500, mrpPaise: 100 },
      ],
      { createMissingCategories: true },
    );
    expect(out).toMatchObject({ created: 2, failedRows: 1 });
    expect((await db.collection("categories").where("name", "==", "Toys").get()).empty).toBe(true);
    expect(out.createdCategories).toEqual(["Personal Care", "Personal Care › Bath & Handwash", "Dairy › Milk Powder"]);
    const soap = (await db.doc(`products/${out.results[0].productId}`).get()).data()!;
    expect(soap.variants[0]).not.toHaveProperty("costPaise");
    const costs = (await db.doc(`productCosts/${out.results[0].productId}`).get()).data()!;
    expect(costs.variants).toEqual({ [soap.variants[0].id]: 3500 });
  });

  it("caps the request size", async () => {
    await expect(importProducts(riya, [])).rejects.toThrow("Send 1–300 rows");
  });
});

describe("rebuildProductOffers", () => {
  it("bumps updatedAt when the product's areaBest changes (catalog delta sync)", async () => {
    const stale = { a1: { v1: { offerId: "o1", sellerId: "s1", pricePaise: 100, mrpPaise: 100 } } };
    await db.doc("products/p1").set({ ...product(), variants: [], areaBest: stale, rank: {} });
    await rebuildProductOffers("p1");
    const snap = await db.doc("products/p1").get();
    expect(snap.get("areaBest")).toEqual({});
    expect(snap.get("updatedAt")).toBeDefined();
  });

  it("leaves updatedAt alone when nothing changed", async () => {
    await db.doc("products/p1").set({ ...product(), variants: [], areaBest: {}, rank: {} });
    await rebuildProductOffers("p1");
    expect((await db.doc("products/p1").get()).get("updatedAt")).toBeUndefined();
  });
});

describe("deleteProduct", () => {
  const variantsOf = async (id: string) =>
    ((await db.doc(`products/${id}`).get()).get("variants") as { id: string }[]).map((v) => v.id);

  it("deletes a product with no stock or listings, its empty rows, and bumps the sync epoch", async () => {
    const { id } = await saveProduct(
      riya,
      product({ variants: [{ label: "400 g", pricePaise: 39900, mrpPaise: 39900, gtin: "03017620422003" }] }),
    );
    const [v1] = await variantsOf(id);
    expect((await db.doc("barcodes/03017620422003").get()).get("productId")).toBe(id);
    await db.doc(`inventory/${STORE_A}_${v1}`).set({ storeId: STORE_A, variantId: v1, productId: id, quantity: 0 });

    await deleteProduct(riya, id);

    expect((await db.doc(`products/${id}`).get()).exists).toBe(false);
    expect((await db.doc(`inventory/${STORE_A}_${v1}`).get()).exists).toBe(false);
    expect((await db.doc("barcodes/03017620422003").get()).exists).toBe(false);
    expect((await db.doc("config/catalogSync").get()).get("epoch")).toBe(1);
    expect(await audits("product.delete")).toEqual([
      expect.objectContaining({ target: `products/${id}`, after: null }),
    ]);
  });

  it("refuses while stock is on the shelf or awaiting pickup", async () => {
    const { id } = await saveProduct(riya, product());
    const [v1] = await variantsOf(id);
    const row = db.doc(`inventory/${STORE_A}_${v1}`);
    await row.set({ storeId: STORE_A, variantId: v1, quantity: 4 });
    await db.doc(`inventory/${STORE_B}_${v1}`).set({ storeId: STORE_B, variantId: v1, quantity: 6 });
    const storeName = async (id: string) => (await db.doc(`stores/${id}`).get()).get("name");
    await expect(deleteProduct(riya, id)).rejects.toThrow(
      `Still has 10 in stock (${await storeName(STORE_B)} 6, ${await storeName(STORE_A)} 4)`,
    );
    await db.doc(`inventory/${STORE_B}_${v1}`).delete();
    await row.set({ storeId: STORE_A, variantId: v1, quantity: 0, reserved: 2 });
    await expect(deleteProduct(riya, id)).rejects.toThrow("waiting for pickup");
    expect((await db.doc(`products/${id}`).get()).exists).toBe(true);
    expect((await db.doc("config/catalogSync").get()).exists).toBe(false);
  });

  it("refuses while a seller lists it", async () => {
    const { id } = await saveProduct(riya, product());
    const [v1] = await variantsOf(id);
    await db.doc("listings/l1").set({ sellerId: "s1", productId: id, variantId: v1, isActive: true });
    await expect(deleteProduct(riya, id)).rejects.toThrow("Listed by 1 seller");
    expect((await db.doc(`products/${id}`).get()).exists).toBe(true);
  });

  it("is not-found for an unknown id", async () => {
    await expect(deleteProduct(riya, "nope")).rejects.toThrow("Product not found");
  });
});
