import { describe, expect, it } from "vitest";
import {
  backInStock,
  boughtTogether,
  parseComment,
  parseInstructions,
  parseStars,
  publicStoreFrom,
  publicTracking,
  trackingLinkLive,
} from "../../src/customer/model";

const ts = (ms: number) => ({ toMillis: () => ms });

describe("parseInstructions", () => {
  it("keeps known ones once, in the app's order", () => {
    expect(parseInstructions(["pet_at_home", "no_doorbell", "no_doorbell", "x", 3])).toEqual(["no_doorbell", "pet_at_home"]);
  });
  it("is empty for anything else", () => {
    expect(parseInstructions("no_doorbell")).toEqual([]);
    expect(parseInstructions(undefined)).toEqual([]);
  });
});

describe("publicStoreFrom", () => {
  it("drops the phone and address", () => {
    const p = publicStoreFrom({
      name: "Sharma General Store",
      serviceAreaId: "purulia",
      phone: "+919800000000",
      address: "12 Main Rd",
      hours: { open: "08:00", close: "23:00" },
      lat: 23.3,
      lng: 86.4,
    });
    expect(p).toEqual({
      name: "Sharma General Store",
      serviceAreaId: "purulia",
      hours: { open: "08:00", close: "23:00" },
      lat: 23.3,
      lng: 86.4,
    });
  });
  it("is null for a switched-off or missing store", () => {
    expect(publicStoreFrom({ name: "x", isActive: false })).toBeNull();
    expect(publicStoreFrom(undefined)).toBeNull();
  });
});

describe("ratings input", () => {
  it("accepts whole 1–5 stars only", () => {
    expect([0, 1, 5, 6, 2.5, "4"].map(parseStars)).toEqual([null, 1, 5, null, null, null]);
  });
  it("trims and caps comments", () => {
    expect(parseComment("  great   service ")).toBe("great service");
    expect(parseComment("   ")).toBeNull();
    expect(parseComment("x".repeat(400))?.length).toBe(300);
  });
});

describe("backInStock", () => {
  it("finds out-of-stock → in-stock flips only", () => {
    const before = { a1: { v1: { inStock: false }, v2: { inStock: true }, v3: { inStock: false } } };
    const after = { a1: { v1: { inStock: true }, v2: { inStock: true }, v3: { inStock: false }, v4: { inStock: true } } };
    expect(backInStock(before, after)).toEqual([{ areaId: "a1", variantId: "v1" }]);
  });
});

describe("boughtTogether", () => {
  it("ranks partners by shared orders, ignoring one-offs", () => {
    const pairs = boughtTogether([
      ["milk", "bread", "eggs"],
      ["milk", "bread"],
      ["milk", "eggs", "eggs"],
      ["milk", "eggs"],
      ["milk", "tea"],
    ]);
    expect(pairs.get("milk")).toEqual(["eggs", "bread"]);
    expect(pairs.get("tea")).toBeUndefined();
  });
});

describe("shared tracking", () => {
  it("shows no address, phone or prices; rider by first name", () => {
    const t = publicTracking({
      status: "out_for_delivery",
      etaMinutes: 12,
      placedAt: ts(1000),
      riderName: "Ravi Kumar",
      riderPhone: "+91",
      addressText: "secret",
      totalPaise: 47700,
      items: [{ quantity: 2 }, { quantity: 1 }],
    });
    expect(t).toEqual({ status: "out_for_delivery", etaMinutes: 12, placedAtMs: 1000, riderFirstName: "Ravi", itemCount: 3 });
  });
  it("links stay live until an hour after delivery", () => {
    const now = 10 * 3600_000;
    expect(trackingLinkLive({ status: "out_for_delivery" }, now)).toBe(true);
    expect(trackingLinkLive({ status: "delivered", deliveredAt: ts(now - 30 * 60_000) }, now)).toBe(true);
    expect(trackingLinkLive({ status: "delivered", deliveredAt: ts(now - 2 * 3600_000) }, now)).toBe(false);
    expect(trackingLinkLive(undefined, now)).toBe(false);
  });
});

describe("invoicePdf", () => {
  it("builds a PDF, even with ₹ and Indic text in item names", async () => {
    const { invoicePdf } = await import("../../src/customer/files");
    const bytes = await invoicePdf(
      "ZY1",
      {
        items: [{ name: "আলু ₹ Potato", unit: "1 kg", quantity: 2, pricePaise: 4000 }],
        itemTotalPaise: 8000,
        deliveryFeePaise: 2500,
        totalPaise: 10500,
        paymentMethod: "UPI",
      },
      { legalName: "Zyppi", address: "Purulia", gstin: null, fssaiNo: null },
    );
    expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe("%PDF-");
  });
});

describe("validateInvoiceConfig", () => {
  it("accepts a full, valid set and upper-cases the GSTIN", async () => {
    const { validateInvoiceConfig } = await import("../../src/admin/settings_model");
    expect(
      validateInvoiceConfig({
        legalName: "Zyppi Retail Pvt Ltd",
        address: "12 Ranchi Road, Purulia 723101",
        gstin: "19abcde1234f1z5",
        fssaiNo: "12345678901234",
      }),
    ).toEqual({
      legalName: "Zyppi Retail Pvt Ltd",
      address: "12 Ranchi Road, Purulia 723101",
      gstin: "19ABCDE1234F1Z5",
      fssaiNo: "12345678901234",
    });
  });
  it("refuses a malformed GSTIN or FSSAI number", async () => {
    const { validateInvoiceConfig } = await import("../../src/admin/settings_model");
    const base = { legalName: "Zyppi", address: "12 Ranchi Road, Purulia" };
    expect(() => validateInvoiceConfig({ ...base, gstin: "12345" })).toThrow();
    expect(() => validateInvoiceConfig({ ...base, fssaiNo: "12ab" })).toThrow();
    expect(validateInvoiceConfig(base).gstin).toBeNull();
  });
});
