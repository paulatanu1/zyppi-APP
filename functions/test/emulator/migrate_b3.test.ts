import { Timestamp } from "firebase-admin/firestore";
import { beforeEach, describe, expect, it } from "vitest";
import { changesOf, migrateOrders, migrateRiders, migrateSellers, parseCliArgs } from "../../scripts/migrate_b3_lib";
import { db } from "../../src/shared/firebase";

async function wipe() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  await fetch(`http://${host}/emulator/v1/projects/${process.env.GCLOUD_PROJECT}/databases/(default)/documents`, { method: "DELETE" });
}

const placedAt = Timestamp.fromMillis(Date.parse("2026-12-01T06:00:00Z"));
/** An order with the old fields (before Batch 3). */
const legacy = (over: Record<string, unknown> = {}) => ({
  status: "delivered",
  placedAt,
  items: [{ productId: "p1", variantId: "v1", sellerId: "s1", quantity: 2, pricePaise: 10000, payoutPaise: 9000, marginPaise: 1000 }],
  sellerTotals: { s1: { itemTotalPaise: 20000, payoutPaise: 18000 } },
  payoutTotalPaise: 18000,
  marginTotalPaise: 2000,
  pickups: { st1: { seq: 1, storeName: "Shop", sellerId: "s1", otpRequired: true, status: "picked", address: "Rd", lat: 23.3, lng: 86.3, phone: "+91980" } },
  pickupOrder: ["st1"],
  ...over,
});
const ops = (id: string) => db.doc(`orders/${id}/private/ops`);
const quiet = { apply: false, scrub: false };

describe("migrate-b3-orders", () => {
  beforeEach(wipe);

  it("dry run → apply → re-run makes 0 changes; statsCounted follows the old counting", async () => {
    await db.doc("orders/a").set(legacy());
    await db.doc("orders/b").set(legacy({ status: "cancelled" }));
    await db.doc("orders/c").set(legacy());
    await ops("c").set({ stops: {}, lines: {} }); // partial: fill the rest

    const dry = await migrateOrders(db, quiet);
    expect([dry.scanned, dry.created, dry.filled, dry.unchanged]).toEqual([3, 2, 1, 0]);
    expect((await ops("a").get()).exists).toBe(false); // nothing written

    const applied = await migrateOrders(db, { ...quiet, apply: true });
    expect(changesOf(applied)).toBe(3);
    const a = (await ops("a").get()).data()!;
    expect(a.lines["s1|p1|v1"]).toEqual({ payoutPaise: 9000, marginPaise: 1000 });
    expect(a.stops.st1).toEqual({ address: "Rd", lat: 23.3, lng: 86.3, phone: "+91980" });
    expect(a.statsCounted).toEqual({ payoutPaise: 18000, marginPaise: 2000 });
    expect((await ops("b").get()).get("statsCounted")).toEqual({ payoutPaise: 0, marginPaise: 0 });
    // A filled doc keeps what it had.
    expect((await ops("c").get()).get("stops")).toEqual({});
    expect((await ops("c").get()).get("payoutTotalPaise")).toBe(18000);
    // The order itself is untouched in Phase A.
    expect((await db.doc("orders/a").get()).get("payoutTotalPaise")).toBe(18000);

    const again = await migrateOrders(db, { ...quiet, apply: true });
    expect(changesOf(again)).toBe(0);
    expect(again.unchanged).toBe(3);
  });

  it("Phase B removes old fields only where ops exists; idempotent", async () => {
    await db.doc("orders/with").set(legacy());
    await db.doc("orders/without").set(legacy());
    await migrateOrders(db, { ...quiet, apply: true });
    await ops("without").delete(); // a missing private doc

    const dry = await migrateOrders(db, { apply: false, scrub: true });
    expect([dry.scrubbed, dry.skippedNoPrivate]).toEqual([1, 1]);
    expect((await db.doc("orders/with").get()).get("sellerTotals")).toBeDefined();

    const done = await migrateOrders(db, { apply: true, scrub: true });
    expect([done.scrubbed, done.skippedNoPrivate]).toEqual([1, 1]);
    const w = (await db.doc("orders/with").get()).data()!;
    expect(w.sellerTotals).toBeUndefined();
    expect(w.payoutTotalPaise).toBeUndefined();
    expect(w.marginTotalPaise).toBeUndefined();
    expect(w.items[0]).toEqual({ productId: "p1", variantId: "v1", sellerId: "s1", quantity: 2, pricePaise: 10000 });
    expect(w.pickups.st1).toEqual({ seq: 1, storeName: "Shop", sellerId: "s1", otpRequired: true, status: "picked" });
    // Without ops: untouched.
    expect((await db.doc("orders/without").get()).data()).toEqual(legacy());

    const again = await migrateOrders(db, { apply: true, scrub: true });
    expect([again.scrubbed, again.unchanged, again.skippedNoPrivate]).toEqual([0, 1, 1]);
  });

  it("Phase A builds ops from the order as it is when written, not the page snapshot (QA D1)", async () => {
    await db.doc("orders/race").set(legacy({ status: "placed" }));
    // A partial cancel lands after the page read: s1's line goes, s2's stays.
    const s2 = { productId: "p2", variantId: "v2", sellerId: "s2", quantity: 1, pricePaise: 5000, payoutPaise: 4000, marginPaise: 1000 };
    const r = await migrateOrders(db, {
      ...quiet,
      apply: true,
      beforeWrite: async (id) => {
        await db.doc(`orders/${id}`).update({
          items: [s2],
          sellerTotals: { s2: { itemTotalPaise: 5000, payoutPaise: 4000 } },
          payoutTotalPaise: 4000,
          marginTotalPaise: 1000,
          pickups: { st2: { seq: 1, storeName: "Two", sellerId: "s2", otpRequired: true, status: "accepted", lat: 23.4, lng: 86.4 } },
        });
      },
    });
    expect(r.created).toBe(1);
    const p = (await ops("race").get()).data()!;
    expect(Object.keys(p.lines)).toEqual(["s2|p2|v2"]);
    expect(p.sellerTotals).toEqual({ s2: { itemTotalPaise: 5000, payoutPaise: 4000 } });
    expect([p.payoutTotalPaise, p.marginTotalPaise]).toEqual([4000, 1000]);
    expect(p.statsCounted).toEqual({ payoutPaise: 4000, marginPaise: 1000 });
    expect(Object.keys(p.stops)).toEqual(["st2"]);
  });

  it("Phase A fill also reads the order inside the transaction", async () => {
    await db.doc("orders/f").set(legacy({ status: "placed" }));
    await ops("f").set({ stops: {}, lines: {} });
    await migrateOrders(db, {
      ...quiet,
      apply: true,
      beforeWrite: (id) => db.doc(`orders/${id}`).update({ payoutTotalPaise: 1234 }).then(() => undefined),
    });
    expect((await ops("f").get()).get("payoutTotalPaise")).toBe(1234);
  });

  it("pages and resumes with startAfter", async () => {
    for (const id of ["o1", "o2", "o3"]) await db.doc(`orders/${id}`).set(legacy());
    const first = await migrateOrders(db, { ...quiet, pageSize: 2 });
    expect([first.scanned, first.lastId]).toEqual([3, "o3"]);
    const rest = await migrateOrders(db, { ...quiet, startAfter: "o1", pageSize: 2 });
    expect([rest.scanned, rest.created]).toEqual([2, 2]);
  });
});

describe("migrate-b3-sellers", () => {
  beforeEach(wipe);
  const docs = { selfie: { path: "sellers/s1/kyc/s.jpg", lat: null, lng: null, takenAt: null } };

  it("dry run → apply → re-run 0; Phase B scrubs only where private/owner exists and masks the UPI ID", async () => {
    await db.doc("sellers/s1").set({
      shopName: "Sima", pan: "ABCDE1234F", aadhaarLast4: "4321", email: "s@x.in", docs,
      payout: { method: "upi", upiId: "sima@okaxis", accountLast4: null, ifsc: null },
    });
    await db.doc("sellers/s1/private/payout").set({ method: "upi", upiId: "sima@okaxis" });
    await db.doc("sellers/s2").set({ shopName: "Raju", pan: "FGHIJ5678K" });

    const dry = await migrateSellers(db, quiet);
    expect([dry.created, dry.unchanged]).toEqual([2, 0]);
    expect((await db.doc("sellers/s1/private/owner").get()).exists).toBe(false);

    await migrateSellers(db, { ...quiet, apply: true });
    expect((await db.doc("sellers/s1/private/owner").get()).data()).toMatchObject({ pan: "ABCDE1234F", aadhaarLast4: "4321", email: "s@x.in", docs });
    expect(changesOf(await migrateSellers(db, { ...quiet, apply: true }))).toBe(0);

    // s2's private doc goes missing: Phase B must leave its main doc alone.
    await db.doc("sellers/s2/private/owner").delete();
    const scrub = await migrateSellers(db, { apply: true, scrub: true });
    expect([scrub.scrubbed, scrub.skippedNoPrivate]).toEqual([1, 1]);
    const s1 = (await db.doc("sellers/s1").get()).data()!;
    expect([s1.pan, s1.aadhaarLast4, s1.email, s1.docs]).toEqual([undefined, undefined, undefined, undefined]);
    expect(s1.payout).toEqual({ method: "upi", upiId: null, upiMasked: "si••••@okaxis", accountLast4: null, ifsc: null });
    expect((await db.doc("sellers/s2").get()).get("pan")).toBe("FGHIJ5678K");
    expect(changesOf(await migrateSellers(db, { apply: true, scrub: true }))).toBe(0);
  });

  it("Phase A fills only what private/owner lacks (a newer value there wins)", async () => {
    await db.doc("sellers/s1").set({ pan: "ABCDE1234F", email: "old@x.in", docs });
    await db.doc("sellers/s1/private/owner").set({ pan: "ZZZZZ9999Z", email: "", docs: {} });
    const r = await migrateSellers(db, { ...quiet, apply: true });
    expect(r.filled).toBe(1);
    expect((await db.doc("sellers/s1/private/owner").get()).data()).toMatchObject({ pan: "ZZZZZ9999Z", email: "old@x.in", aadhaarLast4: "", docs });
  });
});

describe("migrate-b3-riders", () => {
  beforeEach(wipe);
  const summary = (upiId: string | null) => ({ method: "upi", upiId, accountLast4: null, ifsc: null });

  it("masks main-doc UPI IDs that match private/payout: dry run → apply → re-run 0", async () => {
    await db.doc("riders/r1").set({ fullName: "Raju", payout: summary("raju@okaxis") });
    await db.doc("riders/r1/private/payout").set({ method: "upi", upiId: "raju@okaxis" });
    await db.doc("riders/r2").set({ fullName: "No private", payout: summary("nop@ybl") });
    await db.doc("riders/r3").set({ fullName: "Mismatch", payout: summary("old@ybl") });
    await db.doc("riders/r3/private/payout").set({ method: "upi", upiId: "new@ybl" });
    await db.doc("riders/r4").set({ fullName: "Bank", payout: { method: "bank", upiId: null, accountLast4: "1234", ifsc: "SBIN0001234" } });
    await db.doc("riders/r4/private/payout").set({ method: "bank", accountNumber: "9991234" });
    await db.doc("riders/r5").set({ fullName: "Switched to bank", payout: summary("was@ybl") });
    await db.doc("riders/r5/private/payout").set({ method: "bank", accountNumber: "9991234" });

    const dry = await migrateRiders(db, quiet);
    expect([dry.scanned, dry.scrubbed, dry.skippedNoPrivate, dry.unchanged]).toEqual([5, 1, 3, 1]);
    expect((await db.doc("riders/r1").get()).get("payout.upiId")).toBe("raju@okaxis");

    const done = await migrateRiders(db, { ...quiet, apply: true });
    expect([done.scrubbed, done.skippedNoPrivate]).toEqual([1, 3]);
    expect((await db.doc("riders/r1").get()).get("payout")).toEqual({
      method: "upi", upiId: null, upiMasked: "ra••••@okaxis", accountLast4: null, ifsc: null,
    });
    // Skipped: no private doc, a different UPI ID, private not UPI.
    expect((await db.doc("riders/r2").get()).get("payout.upiId")).toBe("nop@ybl");
    expect((await db.doc("riders/r3").get()).get("payout.upiId")).toBe("old@ybl");
    expect((await db.doc("riders/r5").get()).get("payout.upiId")).toBe("was@ybl");

    const again = await migrateRiders(db, { ...quiet, apply: true });
    expect(changesOf(again)).toBe(0);
    expect([again.unchanged, again.skippedNoPrivate]).toEqual([2, 3]);
  });

  it("a rider changed between the page read and the write is a conflict, not overwritten", async () => {
    await db.doc("riders/r1").set({ payout: summary("raju@okaxis") });
    await db.doc("riders/r1/private/payout").set({ method: "upi", upiId: "raju@okaxis" });
    const r = await migrateRiders(db, {
      ...quiet,
      apply: true,
      beforeWrite: (id) => db.doc(`riders/${id}`).update({ fullName: "Raju M" }).then(() => undefined),
    });
    expect([r.scrubbed, r.conflicts]).toEqual([0, 1]);
    expect(changesOf(await migrateRiders(db, { ...quiet, apply: true }))).toBe(1);
  });
});

describe("migration CLI arguments", () => {
  it("requires --project and defaults to a dry run", () => {
    expect(() => parseCliArgs([])).toThrow("--project");
    expect(() => parseCliArgs(["--project", "--apply"])).toThrow("--project");
    expect(parseCliArgs(["--project", "demo-x"])).toEqual({ projectId: "demo-x", apply: false, scrub: false, startAfter: null });
    expect(parseCliArgs(["--project", "demo-x", "--apply", "--scrub", "--startAfter", "o9"])).toEqual({
      projectId: "demo-x", apply: true, scrub: true, startAfter: "o9",
    });
  });
});
