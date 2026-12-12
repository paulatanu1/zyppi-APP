import { beforeEach, describe, expect, it } from "vitest";
import { dropSellers } from "../../src/orders/partial_cancel";
import type { PayURefunds } from "../../src/payments/payu";
import { leftPending, sellerRegisterDevice, sellerReportIssue } from "../../src/marketplace/seller_orders";
import { deleteLoginDevices } from "../../src/marketplace/sellers";
import { db } from "../../src/shared/firebase";
import type { Actor } from "../../src/shared/roles";
import { UID, resetData } from "./fixtures";

const call = (uid: string, data: Record<string, unknown>) =>
  ({ auth: { uid, token: { firebase: { sign_in_provider: "password" } } }, app: { appId: "test" }, data, rawRequest: {} }) as never;
const run = (fn: unknown, uid: string, data: Record<string, unknown>) =>
  (fn as { run: (r: never) => Promise<unknown> }).run(call(uid, data));

async function seedShop(sellerId: string, logins: Record<string, "owner" | "staff">) {
  await db.doc(`sellers/${sellerId}`).set({ status: "approved" });
  for (const [uid, role] of Object.entries(logins)) await db.doc(`sellerUsers/${uid}`).set({ sellerId, role });
}

const devices = async (sellerId: string) => (await db.collection(`sellers/${sellerId}/devices`).get()).docs;
const token = (i: number) => `token-${String(i).padStart(3, "0")}-${"x".repeat(30)}`;

describe("deleteLoginDevices (M-3)", () => {
  beforeEach(() => resetData());

  it("deletes only that login's devices of that shop", async () => {
    await db.doc("sellers/s1/devices/a").set({ token: token(1), uid: "u-staff" });
    await db.doc("sellers/s1/devices/b").set({ token: token(2), uid: "u-staff" });
    await db.doc("sellers/s1/devices/c").set({ token: token(3), uid: "u-owner" });
    await db.doc("sellers/s2/devices/d").set({ token: token(4), uid: "u-staff" });
    await deleteLoginDevices("s1", "u-staff");
    expect((await devices("s1")).map((d) => d.id)).toEqual(["c"]);
    expect((await devices("s2")).map((d) => d.id)).toEqual(["d"]);
  });
});

describe("sellerRegisterDevice cap (M-10)", () => {
  beforeEach(() => resetData());

  it("registering 12 tokens keeps the newest 10 of that login; other logins untouched", async () => {
    await seedShop("s1", { "u-owner": "owner", "u-staff": "staff" });
    await run(sellerRegisterDevice, "u-staff", { token: token(900), platform: "android" });
    for (let i = 1; i <= 12; i++) await run(sellerRegisterDevice, "u-owner", { token: token(i), platform: "android" });
    const all = await devices("s1");
    const owner = all.filter((d) => d.get("uid") === "u-owner").map((d) => d.get("token") as string);
    expect(owner).toHaveLength(10);
    expect(owner).toContain(token(12));
    expect(owner).not.toContain(token(1));
    expect(all.filter((d) => d.get("uid") === "u-staff")).toHaveLength(1);
  });
});

describe("sellerReportIssue (M-11)", () => {
  beforeEach(() => resetData());

  const seed = async (mine: string, status = "placed") => {
    await seedShop("s1", { "u-r1": "owner" });
    await db.doc("orders/o-r").set({ userId: UID, status, sellerIds: ["s1"], sellerStatus: { s1: mine } });
  };

  it("refuses NOT_PACKING before accepting or once cancelled", async () => {
    await seed("pending");
    await expect(run(sellerReportIssue, "u-r1", { orderId: "o-r", note: "Milk leaking" })).rejects.toThrow("NOT_PACKING");
    await db.doc("orders/o-r").update({ "sellerStatus.s1": "accepted", status: "cancelled" });
    await expect(run(sellerReportIssue, "u-r1", { orderId: "o-r", note: "Milk leaking" })).rejects.toThrow("NOT_PACKING");
    expect((await db.doc("sellers/s1").get()).get("stats.itemIssues")).toBeUndefined();
  });

  it("counts itemIssues once per order, keeps the latest note", async () => {
    await seed("accepted");
    await run(sellerReportIssue, "u-r1", { orderId: "o-r", note: "Milk leaking" });
    await db.doc("orders/o-r").update({ "sellerStatus.s1": "ready" });
    await run(sellerReportIssue, "u-r1", { orderId: "o-r", note: "Bread squashed" });
    expect((await db.doc("sellers/s1").get()).get("stats.itemIssues")).toBe(1);
    const o = (await db.doc("orders/o-r").get()).data()!;
    expect(o.sellerIssues.s1).toMatchObject({ note: "Bread squashed", reported: true, by: "u-r1" });
    expect(o.opsAlerts.sellerIssue).toBeDefined();
  });
});

describe("leftPending on a real drop (M-1)", () => {
  beforeEach(() => resetData());

  const system: Actor = { uid: "system:seller", role: "ops", email: null };
  const payu: PayURefunds = { request: async () => ({ ok: true, requestId: "r" }), check: async () => "succeeded" };
  const item = (sellerId: string, pricePaise: number) => ({
    productId: `p-${sellerId}`, variantId: `v-${sellerId}`, name: `Item ${sellerId}`, unit: "1 pc", image: null,
    quantity: 1, pricePaise, sellerId, sellerName: `Shop ${sellerId}`, offerId: null, model: "commission",
    payoutPaise: pricePaise - 10, marginPaise: 10,
  });

  it("an expired drop of a pending shop stops its ring; the shop that accepted is unaffected", async () => {
    await db.doc("inventory/st1_s1_v-s1").set({ storeId: "st1", sellerId: "s1", productId: "p-s1", variantId: "v-s1", quantity: 0, reserved: 1 });
    await db.doc("inventory/st2_s2_v-s2").set({ storeId: "st2", sellerId: "s2", productId: "p-s2", variantId: "v-s2", quantity: 0, reserved: 1 });
    await db.doc("orders/o-x").set({
      userId: UID,
      status: "placed",
      items: [item("s1", 10000), item("s2", 15000)],
      allocations: [
        { storeId: "st1", sellerId: "s1", productId: "p-s1", variantId: "v-s1", quantity: 1 },
        { storeId: "st2", sellerId: "s2", productId: "p-s2", variantId: "v-s2", quantity: 1 },
      ],
      pickups: {
        st1: { sellerId: "s1", otpRequired: true, status: "pending", items: [] },
        st2: { sellerId: "s2", otpRequired: true, status: "accepted", items: [] },
      },
      pickupOrder: ["st1", "st2"],
      pickupCount: 2,
      reservedStores: ["st1", "st2"],
      sellerIds: ["s1", "s2"],
      sellerStatus: { s1: "pending", s2: "accepted" },
      sellerIssues: { s1: { note: "Milk leaking", reported: true } },
      sellersPending: true,
      sellerTotals: { s1: { itemTotalPaise: 10000, payoutPaise: 9990 }, s2: { itemTotalPaise: 15000, payoutPaise: 14990 } },
      itemTotalPaise: 25000,
      discountPaise: 0,
      deliveryFeePaise: 2000,
      totalPaise: 27000,
      walletPaise: 0,
      paymentMethod: "Cash on delivery",
      payment: { method: "Cash on delivery", status: "pending", amountPaise: 27000 },
    });
    const before = (await db.doc("orders/o-x").get()).data()!;
    await dropSellers(system, "o-x", ["s1"], { reason: "Seller didn't accept in time", statusLabel: "expired", issueBy: "system" }, payu);
    const after = (await db.doc("orders/o-x").get()).data()!;
    expect(after.sellerStatus.s1).toBe("expired");
    expect(leftPending(before, after, "s1")).toBe(true);
    expect(leftPending(before, after, "s2")).toBe(false);
    // The drop rewrites the issue but keeps the shop's own "reported" mark.
    expect(after.sellerIssues.s1).toMatchObject({ note: "Seller didn't accept in time", reported: true });
  });
});
