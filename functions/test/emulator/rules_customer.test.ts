import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RulesTestEnvironment,
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import { deleteDoc, doc, getDoc, serverTimestamp, setDoc, updateDoc } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

/** Rules for functions/src/customer (store card, alerts, waitlist, links, invoice config). */
let env: RulesTestEnvironment;

beforeAll(async () => {
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(":");
  env = await initializeTestEnvironment({
    projectId: "demo-zyppi-rules-customer",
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
    await setDoc(doc(db, "publicStores/s1"), { name: "Zyppi Purulia", serviceAreaId: "a1" });
    await setDoc(doc(db, "publicStats/a1_2026-12-07"), { delivered: 38 });
    await setDoc(doc(db, "productPairs/p1"), { ids: ["p2"] });
    await setDoc(doc(db, "areaWaitlist/alice"), { uid: "alice", lat: 23, lng: 86 });
    await setDoc(doc(db, "trackingLinks/t1"), { orderId: "o1", uid: "alice" });
    await setDoc(doc(db, "config/invoice"), { legalName: "Zyppi" });
  });
});

const alert = (uid: string) => ({
  uid,
  productId: "p1",
  variantId: "v1",
  areaId: "a1",
  createdAt: serverTimestamp(),
});

describe("customer extras rules", () => {
  it("lets anyone read public stores, stats and pairs; nobody writes them", async () => {
    const anon = env.unauthenticatedContext().firestore();
    await assertSucceeds(getDoc(doc(anon, "publicStores/s1")));
    await assertSucceeds(getDoc(doc(anon, "publicStats/a1_2026-12-07")));
    await assertSucceeds(getDoc(doc(anon, "productPairs/p1")));
    const alice = env.authenticatedContext("alice").firestore();
    await assertFails(setDoc(doc(alice, "publicStores/s1"), { name: "Mine" }));
    await assertFails(setDoc(doc(alice, "publicStats/a1_2026-12-07"), { delivered: 999 }));
    await assertFails(setDoc(doc(alice, "productPairs/p1"), { ids: [] }));
  });

  it("lets a customer create, read and delete only their own stock alert", async () => {
    const alice = env.authenticatedContext("alice").firestore();
    const id = "stockAlerts/alice_p1_v1_a1";
    await assertSucceeds(setDoc(doc(alice, id), alert("alice")));
    await assertSucceeds(getDoc(doc(alice, id)));
    await assertFails(updateDoc(doc(alice, id), { areaId: "a2" }));
    const bob = env.authenticatedContext("bob").firestore();
    await assertFails(getDoc(doc(bob, id)));
    await assertFails(deleteDoc(doc(bob, id)));
    await assertSucceeds(deleteDoc(doc(alice, id)));
  });

  it("refuses alerts for someone else, with a wrong id, or with extra fields", async () => {
    const alice = env.authenticatedContext("alice").firestore();
    await assertFails(setDoc(doc(alice, "stockAlerts/bob_p1_v1_a1"), alert("bob")));
    await assertFails(setDoc(doc(alice, "stockAlerts/alice_p9_v1_a1"), alert("alice")));
    await assertFails(setDoc(doc(alice, "stockAlerts/alice_p1_v1_a1"), { ...alert("alice"), spam: true }));
    const anon = env.unauthenticatedContext().firestore();
    await assertFails(setDoc(doc(anon, "stockAlerts/x_p1_v1_a1"), alert("x")));
  });

  it("keeps the waitlist, tracking links and invoice details from customers", async () => {
    const alice = env.authenticatedContext("alice").firestore();
    await assertFails(getDoc(doc(alice, "areaWaitlist/alice")));
    await assertFails(setDoc(doc(alice, "areaWaitlist/alice"), { lat: 1, lng: 1 }));
    await assertFails(getDoc(doc(alice, "trackingLinks/t1")));
    await assertFails(getDoc(doc(alice, "config/invoice")));
    const admin = env.authenticatedContext("boss", { admin: true }).firestore();
    await assertSucceeds(getDoc(doc(admin, "areaWaitlist/alice")));
    await assertSucceeds(getDoc(doc(admin, "config/invoice")));
    await assertFails(setDoc(doc(admin, "config/invoice"), { legalName: "x" }));
    await assertFails(getDoc(doc(admin, "trackingLinks/t1")));
  });

  it("accepts the back-in-stock switch on the profile", async () => {
    const alice = env.authenticatedContext("alice").firestore();
    await assertSucceeds(setDoc(doc(alice, "users/alice"), { notifyBackInStock: false }));
    await assertFails(setDoc(doc(alice, "users/alice"), { notifyBackInStock: "no" }));
  });
});
