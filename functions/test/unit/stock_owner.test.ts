import { describe, expect, it } from "vitest";
import { stockOwner } from "../../src/catalog/inventory";

describe("stockOwner", () => {
  it("a seller's shop always holds that seller's stock", () => {
    expect(stockOwner("shop1", undefined)).toBe("shop1");
    expect(stockOwner("shop1", null)).toBe("shop1");
    expect(stockOwner("shop1", "shop1")).toBe("shop1");
    expect(() => stockOwner("shop1", "shop2")).toThrow("only holds its own");
    expect(() => stockOwner("shop1", "zyppi")).toThrow("only holds its own");
  });

  it("a Zyppi store holds Zyppi's stock and supplied stock", () => {
    expect(stockOwner("zyppi", undefined)).toBeNull();
    expect(stockOwner(undefined, "zyppi")).toBeNull();
    expect(stockOwner("zyppi", "supplier1")).toBe("supplier1");
  });
});
