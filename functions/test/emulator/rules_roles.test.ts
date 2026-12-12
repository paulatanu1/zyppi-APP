import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RulesTestEnvironment,
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import { deleteDoc, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

let env: RulesTestEnvironment;

beforeAll(async () => {
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(":");
  env = await initializeTestEnvironment({
    projectId: "demo-zyppi-rules-roles",
    firestore: {
      rules: readFileSync(join(__dirname, "..", "..", "..", "firestore.rules"), "utf8"),
      host,
      port: Number(port),
    },
  });
});

afterAll(() => env.cleanup());

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "products/p1"), { name: "Milk" });
    await setDoc(doc(db, "stores/s1"), { name: "A" });
    await setDoc(doc(db, "inventory/s_v"), { quantity: 5 });
    await setDoc(doc(db, "coupons/ON"), { isActive: true, expiresAt: null });
    await setDoc(doc(db, "config/features"), { placesSearch: true });
    await setDoc(doc(db, "staff/u1"), { role: "ops" });
    await setDoc(doc(db, "auditLogs/a1"), { action: "x" });
    await setDoc(doc(db, "supportKb/k1"), { topic: "refund" });
    await setDoc(doc(db, "inventoryMovements/m1"), { delta: 1 });
    await setDoc(doc(db, "stats/daily/days/2026-11-15"), { orders: 1 });
    await setDoc(doc(db, "stats/events/ids/e1"), { orderId: "o1" });
  });
});

const as = (claims: Record<string, unknown>) =>
  env.authenticatedContext("staff-1", claims).firestore();

describe("staff roles in firestore.rules", () => {
  it("gives each role only its own collections", async () => {
    const catalog = as({ role: "catalog" });
    await assertFails(updateDoc(doc(catalog, "stores/s1"), { name: "B" }));

    // Stores, areas and slots change only through the audited callables.
    const ops = as({ role: "ops" });
    await assertFails(updateDoc(doc(ops, "stores/s1"), { name: "B" }));

    const finance = as({ role: "finance" });
    await assertSucceeds(getDoc(doc(finance, "coupons/ON")));
    // Coupons and home sections change only through the audited callables.
    await assertFails(updateDoc(doc(finance, "coupons/ON"), { isActive: false }));
    await assertFails(setDoc(doc(catalog, "homeSections/h1"), { isActive: false }));
    await assertSucceeds(getDoc(doc(catalog, "bannerStats/h1__b1")));
    await assertFails(setDoc(doc(catalog, "bannerStats/h1__b1"), { clicks: 9 }));
    await assertFails(getDoc(doc(ops, "bannerStats/h1__b1")));
    await assertSucceeds(getDoc(doc(finance, "inventory/s_v")));
  });

  it("routes product, category and stock writes through the callables", async () => {
    for (const claims of [{ role: "catalog" }, { role: "ops" }, { role: "super_admin" }]) {
      const db = as(claims);
      await assertFails(updateDoc(doc(db, "products/p1"), { name: "x" }));
      await assertFails(setDoc(doc(db, "categories/c1"), { name: "x" }));
      await assertFails(updateDoc(doc(db, "inventory/s_v"), { quantity: 9 }));
    }
  });

  it("shows stock history to ops and catalog only", async () => {
    await assertSucceeds(getDoc(doc(as({ role: "ops" }), "inventoryMovements/m1")));
    await assertSucceeds(getDoc(doc(as({ role: "catalog" }), "inventoryMovements/m1")));
    await assertFails(getDoc(doc(as({ role: "support" }), "inventoryMovements/m1")));
    await assertFails(setDoc(doc(as({ role: "ops" }), "inventoryMovements/m2"), { delta: 1 }));
  });

  it("treats super_admin and the legacy admin claim as everything", async () => {
    for (const claims of [{ role: "super_admin" }, { admin: true }]) {
      const db = as(claims);
      await assertSucceeds(getDoc(doc(db, "staff/u1")));
      await assertSucceeds(getDoc(doc(db, "auditLogs/a1")));
    }
  });

  it("ignores unknown role values", async () => {
    const rider = as({ role: "rider" });
    await assertFails(getDoc(doc(rider, "inventory/s_v")));
    await assertFails(getDoc(doc(rider, "staff/u1")));
  });

  it("makes feature switches public to read and function-only to write", async () => {
    await assertSucceeds(getDoc(doc(env.unauthenticatedContext().firestore(), "config/features")));
    await assertFails(
      setDoc(doc(as({ role: "super_admin" }), "config/features"), { placesSearch: false }),
    );
  });

  it("F1: config/appReleases is public to read and function-only to write", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "config/appReleases"), { rider: { latestVersionCode: 20 }, serverEnforce: { rider: false } });
    });
    await assertSucceeds(getDoc(doc(env.unauthenticatedContext().firestore(), "config/appReleases")));
    await assertSucceeds(getDoc(doc(env.authenticatedContext("ravi").firestore(), "config/appReleases")));
    const writers = [
      env.unauthenticatedContext().firestore(),
      env.authenticatedContext("ravi").firestore(),
      env.authenticatedContext("shop1", { sellerId: "shop1", sellerRole: "owner" }).firestore(),
      as({ role: "super_admin" }),
      as({ admin: true }),
    ];
    for (const w of writers) {
      await assertFails(setDoc(doc(w, "config/appReleases"), { serverEnforce: { rider: true } }));
      await assertFails(updateDoc(doc(w, "config/appReleases"), { "serverEnforce.rider": true }));
      await assertFails(deleteDoc(doc(w, "config/appReleases")));
    }
  });

  it("lets staff read the staff list; only super_admin reads the audit log", async () => {
    await assertSucceeds(getDoc(doc(as({ role: "support" }), "staff/u1")));
    await assertFails(getDoc(doc(env.authenticatedContext("alice").firestore(), "staff/u1")));
    await assertFails(getDoc(doc(as({ role: "ops" }), "auditLogs/a1")));
    await assertFails(setDoc(doc(as({ role: "super_admin" }), "auditLogs/a2"), { action: "fake" }));
    await assertFails(setDoc(doc(as({ role: "super_admin" }), "staff/u2"), { role: "ops" }));
  });

  it("lets any staff role read report counters, and nobody write them", async () => {
    await assertSucceeds(getDoc(doc(as({ role: "catalog" }), "stats/daily/days/2026-11-15")));
    await assertFails(getDoc(doc(env.authenticatedContext("u1").firestore(), "stats/daily/days/2026-11-15")));
    await assertFails(getDoc(doc(as({ role: "super_admin" }), "stats/events/ids/e1")));
    await assertFails(setDoc(doc(as({ role: "super_admin" }), "stats/daily/days/2026-11-16"), { orders: 9 }));
  });

  it("gives the knowledge base to support only", async () => {
    await assertSucceeds(getDoc(doc(as({ role: "support" }), "supportKb/k1")));
    // Edits go through adminSaveKbEntry, which re-embeds the questions.
    await assertFails(setDoc(doc(as({ role: "support" }), "supportKb/k2"), { title: {} }));
    await assertFails(getDoc(doc(as({ role: "catalog" }), "supportKb/k1")));
  });
});

describe("stores in firestore.rules", () => {
  it("are read only by staff and approved riders (they hold the seller's phone)", async () => {
    await assertSucceeds(getDoc(doc(as({ role: "ops" }), "stores/s1")));
    await assertSucceeds(getDoc(doc(as({ role: "catalog" }), "stores/s1")));
    await assertSucceeds(getDoc(doc(env.authenticatedContext("rider-1", { rider: true }).firestore(), "stores/s1")));

    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), "stores/s1")));
    await assertFails(getDoc(doc(env.authenticatedContext("customer-1").firestore(), "stores/s1")));
    await assertFails(getDoc(doc(env.authenticatedContext("rider-2", { rider: false }).firestore(), "stores/s1")));
  });

  it("let a just-approved rider in before their token carries the claim, but not an applicant", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "riders/rider-new"), { status: "approved" });
      await setDoc(doc(ctx.firestore(), "riders/rider-applied"), { status: "submitted" });
    });
    await assertSucceeds(getDoc(doc(env.authenticatedContext("rider-new").firestore(), "stores/s1")));
    await assertFails(getDoc(doc(env.authenticatedContext("rider-applied").firestore(), "stores/s1")));
  });
});

describe("customer data for the admin customer page", () => {
  const paths = ["users/c1/cart/v1", "users/c1/favourites/p1", "users/c1/notifications/n1"];

  it("staff read a customer's cart, favourites and inbox, but can't change them", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      for (const p of paths) await setDoc(doc(ctx.firestore(), p), { productId: "p1", quantity: 1 });
    });
    const support = as({ role: "support" });
    for (const p of paths) {
      await assertSucceeds(getDoc(doc(support, p)));
      await assertFails(deleteDoc(doc(support, p)));
    }
    const owner = env.authenticatedContext("c1").firestore();
    const other = env.authenticatedContext("c2").firestore();
    for (const p of paths) {
      await assertSucceeds(getDoc(doc(owner, p)));
      await assertFails(getDoc(doc(other, p)));
    }
  });
});

describe("refunds in firestore.rules", () => {
  it("are readable by finance and ops, writable by nobody", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "refunds/r1"), { amountPaise: 100 });
    });
    await assertSucceeds(getDoc(doc(as({ role: "finance" }), "refunds/r1")));
    await assertSucceeds(getDoc(doc(as({ role: "ops" }), "refunds/r1")));
    await assertFails(getDoc(doc(as({ role: "catalog" }), "refunds/r1")));
    await assertFails(setDoc(doc(as({ role: "finance" }), "refunds/r2"), { amountPaise: 1 }));
  });
});
