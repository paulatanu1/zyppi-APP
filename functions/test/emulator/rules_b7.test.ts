import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RulesTestEnvironment, assertFails, assertSucceeds, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, doc, getCountFromServer, getDoc, getDocs, limit, query, setDoc, where } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

// Batch 7 (cost): D2 catalog list needs sign-in, the seller low-stock count
// (B7-6 index), and the rider weeks / months totals (B7-7).

let env: RulesTestEnvironment;

beforeAll(async () => {
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(":");
  env = await initializeTestEnvironment({
    projectId: "demo-zyppi-rules-b7",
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
    await setDoc(doc(db, "products/p1"), { name: "Milk", isActive: true });
    await setDoc(doc(db, "offers/o1"), { productId: "p1", serviceAreaId: "a1", rankScore: 0.9, isActive: true });
    await setDoc(doc(db, "inventory/st_s1_v1"), { sellerId: "s1", quantity: 2 });
    await setDoc(doc(db, "inventory/st_s2_v1"), { sellerId: "s2", quantity: 1 });
    await setDoc(doc(db, "riders/r1/weeks/2026-12-14"), { week: "2026-12-14", deliveries: 3, earnedPaise: 9000 });
    await setDoc(doc(db, "riders/r1/months/2026-12"), { month: "2026-12", deliveries: 3, earnedPaise: 9000 });
  });
});

const customer = () => env.authenticatedContext("alice", { firebase: { sign_in_provider: "google.com" } }).firestore();

describe("products / offers: get is public, list needs sign-in (D2)", () => {
  it("signed out: get works, list and queries don't", async () => {
    const anon = env.unauthenticatedContext().firestore();
    await assertSucceeds(getDoc(doc(anon, "products/p1")));
    await assertSucceeds(getDoc(doc(anon, "offers/o1")));
    await assertFails(getDocs(collection(anon, "products")));
    await assertFails(getDocs(query(collection(anon, "products"), where("isActive", "==", true))));
    await assertFails(getDocs(query(collection(anon, "offers"), where("productId", "==", "p1"))));
  });

  it("a signed-in customer (and an old build's anonymous guest) can list", async () => {
    await assertSucceeds(getDocs(query(collection(customer(), "products"), where("isActive", "==", true))));
    await assertSucceeds(getDocs(query(collection(customer(), "offers"), where("productId", "==", "p1"))));
    const guest = env.authenticatedContext("guest", { firebase: { sign_in_provider: "anonymous" } }).firestore();
    await assertSucceeds(getDocs(collection(guest, "products")));
  });
});

describe("inventory count for the seller Home low-stock (B7-6)", () => {
  const seller = (sellerId: string) => env.authenticatedContext(`owner-${sellerId}`, { sellerId }).firestore();

  it("a seller can count and list its own low stock, not another seller's", async () => {
    const own = query(collection(seller("s1"), "inventory"), where("sellerId", "==", "s1"), where("quantity", "<", 5));
    await assertSucceeds(getCountFromServer(own));
    await assertSucceeds(getDocs(query(own, limit(20))));
    const other = query(collection(seller("s1"), "inventory"), where("sellerId", "==", "s2"), where("quantity", "<", 5));
    await assertFails(getCountFromServer(other));
    await assertFails(getCountFromServer(query(collection(seller("s1"), "inventory"), where("quantity", "<", 5))));
  });
});

describe("rider weeks / months totals (B7-7)", () => {
  it("the rider and ops / finance read them; other riders and customers don't; nobody writes", async () => {
    const r1 = env.authenticatedContext("r1").firestore();
    await assertSucceeds(getDoc(doc(r1, "riders/r1/weeks/2026-12-14")));
    await assertSucceeds(getDoc(doc(r1, "riders/r1/months/2026-12")));
    const ops = env.authenticatedContext("ops-1", { role: "ops" }).firestore();
    await assertSucceeds(getDoc(doc(ops, "riders/r1/months/2026-12")));
    const r2 = env.authenticatedContext("r2").firestore();
    await assertFails(getDoc(doc(r2, "riders/r1/weeks/2026-12-14")));
    await assertFails(getDoc(doc(customer(), "riders/r1/months/2026-12")));
    await assertFails(setDoc(doc(r1, "riders/r1/months/2026-12"), { earnedPaise: 1 }));
  });

  it("the nightly re-rank queue is server-only", async () => {
    await assertFails(getDoc(doc(customer(), "offerRerankQueue/s1")));
  });

  it("config/offersContext (the rebuild-context version, QA D-1) is server-only: nobody reads or writes it", async () => {
    const anon = env.unauthenticatedContext().firestore();
    const admin = env.authenticatedContext("admin-1", { role: "super_admin" }).firestore();
    const seller = env.authenticatedContext("owner-s1", { sellerId: "s1" }).firestore();
    for (const db of [anon, customer(), seller, admin]) {
      await assertFails(getDoc(doc(db, "config/offersContext")));
      await assertFails(setDoc(doc(db, "config/offersContext"), { version: 99 }));
    }
  });
});
