import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import {
  COD_FAILED_DELIVERY_LIMIT,
  COD_UNAVAILABLE,
  CUSTOMER_FAULT_REASONS,
  FAILED_DELIVERY_WINDOW_MS,
  MAX_OPEN_COD_ORDERS,
  TOO_MANY_OPEN_ORDERS,
  codBlocker,
  recentFailedDeliveries,
  withFailedDelivery,
} from "../../src/admin/customers";
import { payUTestOnProd } from "../../src/payments/callables";
import { CANNOT_DELIVER_REASONS } from "../../src/dispatch/model";

const now = Date.UTC(2026, 11, 12, 6);
const DAY = 86_400_000;
const ts = (ms: number) => Timestamp.fromMillis(ms);

describe("failed deliveries in the last 30 days (audit C-4)", () => {
  it("counts only the window", () => {
    const list = [ts(now - FAILED_DELIVERY_WINDOW_MS - 1), ts(now - FAILED_DELIVERY_WINDOW_MS + 1), ts(now - DAY)];
    expect(recentFailedDeliveries(list, now)).toEqual([now - FAILED_DELIVERY_WINDOW_MS + 1, now - DAY]);
    expect(recentFailedDeliveries(undefined, now)).toEqual([]);
    expect(recentFailedDeliveries(["x", null, 5], now)).toEqual([]);
  });

  it("adds one and drops what fell out of the window", () => {
    expect(withFailedDelivery([ts(now - 31 * DAY), ts(now - 2 * DAY)], now)).toEqual([now - 2 * DAY, now]);
    const many = Array.from({ length: 12 }, (_, i) => ts(now - (i + 1) * 1000));
    expect(withFailedDelivery(many, now)).toHaveLength(10);
  });

  it("turns cash on delivery off at the limit, back on as they age out", () => {
    const one = [ts(now - DAY)];
    const two = [ts(now - 29 * DAY), ts(now - DAY)];
    expect(COD_FAILED_DELIVERY_LIMIT).toBe(2);
    expect(codBlocker({ openOrders: 0, failedDeliveries: one, nowMs: now })).toBeNull();
    expect(codBlocker({ openOrders: 0, failedDeliveries: two, nowMs: now })).toBe(COD_UNAVAILABLE);
    expect(codBlocker({ openOrders: 0, failedDeliveries: two, nowMs: now + 2 * DAY })).toBeNull();
  });

  it("allows at most MAX_OPEN_COD_ORDERS open orders", () => {
    expect(MAX_OPEN_COD_ORDERS).toBe(2);
    expect(codBlocker({ openOrders: 1, failedDeliveries: [], nowMs: now })).toBeNull();
    expect(codBlocker({ openOrders: 2, failedDeliveries: [], nowMs: now })).toBe(TOO_MANY_OPEN_ORDERS);
  });
});

describe("PayU TEST mode on the production project (audit C-1)", () => {
  it("is refused only on zippy-app-2024 without PRODUCTION", () => {
    expect(payUTestOnProd("zippy-app-2024", false)).toBe(true);
    expect(payUTestOnProd("zippy-app-2024", true)).toBe(false);
    expect(payUTestOnProd("demo-zyppi", false)).toBe(false);
    expect(payUTestOnProd(undefined, false)).toBe(false);
  });
});

describe("which failed deliveries count", () => {
  it("only the customer's doing", () => {
    expect([...CUSTOMER_FAULT_REASONS].sort()).toEqual(["customer_refused", "customer_unreachable", "wrong_address"]);
    for (const r of CUSTOMER_FAULT_REASONS) expect(CANNOT_DELIVER_REASONS as readonly string[]).toContain(r);
  });
});
