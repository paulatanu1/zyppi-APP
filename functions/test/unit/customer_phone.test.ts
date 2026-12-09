import { describe, expect, it } from "vitest";
import { normalisePhone, phoneChangeBlocker } from "../../src/customer/phone";

describe("changing my mobile number", () => {
  const none = { orderStatuses: [], intentStatuses: [], issueStatuses: [] };

  it("is allowed once every order is delivered or cancelled", () => {
    expect(phoneChangeBlocker(none)).toBeNull();
    expect(
      phoneChangeBlocker({
        orderStatuses: ["delivered", "cancelled"],
        intentStatuses: ["completed", "failed"],
        issueStatuses: ["approved", "open"],
      }),
    ).toBeNull();
  });

  it("waits while an order, a payment or a return pickup is in flight", () => {
    for (const s of ["placed", "packed", "out_for_delivery"]) {
      expect(phoneChangeBlocker({ ...none, orderStatuses: [s] })).toBe("ACTIVE_ORDERS");
    }
    expect(phoneChangeBlocker({ ...none, intentStatuses: ["created"] })).toBe("ACTIVE_ORDERS");
    expect(phoneChangeBlocker({ ...none, issueStatuses: ["returning"] })).toBe("ACTIVE_ORDERS");
  });

  it("normalises and checks the number", () => {
    expect(normalisePhone(" +91 98765-43210 ")).toBe("+919876543210");
    expect(normalisePhone("9876543210")).toBe("9876543210");
    expect(normalisePhone("12345")).toBeNull();
    expect(normalisePhone(42)).toBeNull();
  });
});
