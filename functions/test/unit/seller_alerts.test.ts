import { describe, expect, it } from "vitest";
import { MAX_DEVICES_PER_LOGIN, devicesToEvict, leftPending, reportIssueAllowed } from "../../src/marketplace/seller_orders";
import { LIMITS } from "../../src/shared/rate_limit";

const order = (mine: string | undefined, status = "placed", other = "pending") => ({
  status,
  sellerStatus: { ...(mine === undefined ? {} : { s1: mine }), s2: other },
});

describe("leftPending (M-1)", () => {
  it("pending → accepted / rejected / expired stops the ring", () => {
    for (const next of ["accepted", "rejected", "expired", "ready"]) {
      expect(leftPending(order("pending"), order(next), "s1")).toBe(true);
    }
  });

  it("the shop leaving sellerStatus altogether also counts", () => {
    expect(leftPending(order("pending"), order(undefined), "s1")).toBe(true);
  });

  it("a cancelled order doesn't (the cancelled push stops it)", () => {
    expect(leftPending(order("pending"), order("expired", "cancelled"), "s1")).toBe(false);
  });

  it("still pending, never pending, or another shop's change: no stop", () => {
    expect(leftPending(order("pending"), order("pending", "placed", "accepted"), "s1")).toBe(false);
    expect(leftPending(order("accepted"), order("ready"), "s1")).toBe(false);
    expect(leftPending(order(undefined), order("pending"), "s1")).toBe(false);
    expect(leftPending(order("accepted", "placed", "pending"), order("accepted", "placed", "accepted"), "s1")).toBe(false);
  });

  it("create and delete don't count", () => {
    expect(leftPending(undefined, order("pending"), "s1")).toBe(false);
    expect(leftPending(order("pending"), undefined, "s1")).toBe(false);
  });
});

describe("devicesToEvict (M-10)", () => {
  const at = (ms: number) => ({ toMillis: () => ms });
  const docs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `d${i}`, at: at(1000 + i) }));

  it("keeps up to 10 per login", () => {
    expect(MAX_DEVICES_PER_LOGIN).toBe(10);
    expect(devicesToEvict(docs(10))).toEqual([]);
    expect(devicesToEvict([])).toEqual([]);
  });

  it("evicts the oldest first", () => {
    const evict = devicesToEvict(docs(12)).map((d) => d.id).sort();
    expect(evict).toEqual(["d0", "d1"]);
  });

  it("a doc without `at` (pending server time) is treated as oldest", () => {
    const list = [...docs(10), { id: "x", at: null }];
    expect(devicesToEvict(list).map((d) => d.id)).toEqual(["x"]);
  });

  it("honours a custom keep", () => {
    expect(devicesToEvict(docs(5), 2).map((d) => d.id).sort()).toEqual(["d0", "d1", "d2"]);
  });
});

describe("reportIssueAllowed (M-11)", () => {
  it("only while this shop is packing an open order", () => {
    expect(reportIssueAllowed(order("accepted"), "s1")).toBe(true);
    expect(reportIssueAllowed(order("ready", "packed"), "s1")).toBe(true);
    expect(reportIssueAllowed(order("ready", "out_for_delivery"), "s1")).toBe(true);
  });

  it("not before accepting, after rejecting, or for someone else's order", () => {
    for (const s of ["pending", "rejected", "expired", undefined]) {
      expect(reportIssueAllowed(order(s), "s1")).toBe(false);
    }
  });

  it("not once the order is cancelled or delivered", () => {
    expect(reportIssueAllowed(order("accepted", "cancelled"), "s1")).toBe(false);
    expect(reportIssueAllowed(order("ready", "delivered"), "s1")).toBe(false);
  });

  it("is rate limited at 5 a minute", () => {
    expect(LIMITS.sellerReportIssue).toBe(5);
  });
});
