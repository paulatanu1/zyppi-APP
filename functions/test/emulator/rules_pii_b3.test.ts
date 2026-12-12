import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RulesTestEnvironment, assertFails, assertSucceeds, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

let env: RulesTestEnvironment;

beforeAll(async () => {
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(":");
  env = await initializeTestEnvironment({
    projectId: "demo-zyppi-rules-b3",
    firestore: { rules: readFileSync(join(__dirname, "..", "..", "..", "firestore.rules"), "utf8"), host, port: Number(port) },
  });
});

afterAll(() => env.cleanup());

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "orders/o1"), { userId: "alice", riderId: "ravi", status: "out_for_delivery" });
    await setDoc(doc(db, "orders/o1/private/handover"), { code: "1234", attempts: 0 });
    await setDoc(doc(db, "orders/o1/private/ops"), { payoutTotalPaise: 100, stops: {} });
    await setDoc(doc(db, "orders/o1/private/other"), { x: 1 });
    await setDoc(doc(db, "sellers/shop1"), { shopName: "Shop" });
    await setDoc(doc(db, "sellers/shop1/private/owner"), { pan: "ABCDE1234F" });
    await setDoc(doc(db, "sellers/shop1/private/payout"), { upiId: "shop@upi" });
  });
});

const as = (uid: string, claims: Record<string, unknown> = {}) => env.authenticatedContext(uid, claims).firestore();
const role = (r: string) => as(`staff-${r}`, { role: r });

describe("Batch 3: orders/{id}/private split", () => {
  it("the customer reads handover but not ops", async () => {
    await assertSucceeds(getDoc(doc(as("alice"), "orders/o1/private/handover")));
    await assertFails(getDoc(doc(as("alice"), "orders/o1/private/ops")));
    await assertFails(getDoc(doc(as("alice"), "orders/o1/private/other")));
    await assertFails(getDoc(doc(as("bob"), "orders/o1/private/handover")));
  });

  it("the rider reads neither; ops and finance read ops; support and catalog don't", async () => {
    const ravi = as("ravi", { rider: true });
    await assertFails(getDoc(doc(ravi, "orders/o1/private/ops")));
    await assertFails(getDoc(doc(ravi, "orders/o1/private/handover")));
    await assertSucceeds(getDoc(doc(role("ops"), "orders/o1/private/ops")));
    await assertSucceeds(getDoc(doc(role("finance"), "orders/o1/private/ops")));
    await assertSucceeds(getDoc(doc(role("super_admin"), "orders/o1/private/ops")));
    await assertFails(getDoc(doc(role("support"), "orders/o1/private/ops")));
    await assertFails(getDoc(doc(role("catalog"), "orders/o1/private/ops")));
    // Staff still read the handover code (as before).
    await assertSucceeds(getDoc(doc(role("support"), "orders/o1/private/handover")));
  });

  it("nobody writes them from a client", async () => {
    await assertFails(setDoc(doc(role("ops"), "orders/o1/private/ops"), { x: 1 }));
    await assertFails(setDoc(doc(as("alice"), "orders/o1/private/handover"), { code: "0000" }));
  });
});

describe("Batch 3: sellers/{id}/private split", () => {
  const owner = "sellers/shop1/private/owner";
  const payout = "sellers/shop1/private/payout";

  it("private/owner: the owner, ops and finance; not staff logins, other shops or support", async () => {
    await assertSucceeds(getDoc(doc(as("shop1"), owner)));
    await assertSucceeds(getDoc(doc(as("o2", { sellerId: "shop1", sellerRole: "owner" }), owner)));
    await assertSucceeds(getDoc(doc(role("ops"), owner)));
    await assertSucceeds(getDoc(doc(role("finance"), owner)));
    await assertFails(getDoc(doc(as("st1", { sellerId: "shop1", sellerRole: "staff" }), owner)));
    await assertFails(getDoc(doc(as("o3", { sellerId: "shop2", sellerRole: "owner" }), owner)));
    await assertFails(getDoc(doc(role("support"), owner)));
    await assertFails(getDoc(doc(as("alice"), owner)));
  });

  it("private/payout stays owner and finance only", async () => {
    await assertSucceeds(getDoc(doc(as("shop1"), payout)));
    await assertSucceeds(getDoc(doc(role("finance"), payout)));
    await assertFails(getDoc(doc(role("ops"), payout)));
    await assertFails(getDoc(doc(role("support"), payout)));
    await assertFails(getDoc(doc(as("st1", { sellerId: "shop1", sellerRole: "staff" }), payout)));
  });
});
