import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RulesTestEnvironment, assertFails, assertSucceeds, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, setDoc } from "firebase/firestore";
import { deleteObject, getMetadata, ref, updateMetadata, uploadBytes } from "firebase/storage";
import { afterAll, beforeAll, describe, it } from "vitest";

// Needs the Storage and Firestore emulators (the seller folders read the
// seller doc: cross-service rules, audit R-5). Run with:
//   npm run test:storage
// The project id matches that script's --project: the Storage emulator
// looks the seller doc up in its own project's Firestore.
const host = process.env.FIREBASE_STORAGE_EMULATOR_HOST;
const fsHost = process.env.FIRESTORE_EMULATOR_HOST;

describe.skipIf(!host || !fsHost)("storage.rules KYC folders and releases", () => {
  let env: RulesTestEnvironment;
  const jpg = new Uint8Array([0xff, 0xd8, 0xff]);
  const meta = { contentType: "image/jpeg" };
  const user = (uid: string, provider = "password") =>
    env.authenticatedContext(uid, { firebase: { sign_in_provider: provider } }).storage();

  beforeAll(async () => {
    const [h, port] = host!.split(":");
    const [fh, fport] = fsHost!.split(":");
    env = await initializeTestEnvironment({
      projectId: "demo-zyppi",
      storage: { rules: readFileSync(join(__dirname, "..", "..", "..", "storage.rules"), "utf8"), host: h, port: Number(port) },
      firestore: { rules: readFileSync(join(__dirname, "..", "..", "..", "firestore.rules"), "utf8"), host: fh, port: Number(fport) },
    });
    // shop1 is applying (draft); s1 is an approved shop.
    await sellerStatus("shop1", "draft");
    await sellerStatus("s1", "approved");
  });

  const sellerStatus = (id: string, status: string) =>
    env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `sellers/${id}`), { status });
    });
  afterAll(() => env?.cleanup());

  it("takes the seller app's KYC files, named as it names them", async () => {
    const s = user("shop1");
    await assertSucceeds(uploadBytes(ref(s, "sellers/shop1/kyc/selfie-1732262400000.jpg"), jpg, meta));
    await assertSucceeds(uploadBytes(ref(s, "sellers/shop1/kyc/shopPhoto3-1732262400000.jpg"), jpg, meta));
    await assertSucceeds(uploadBytes(ref(s, "sellers/shop1/kyc/signature-1732262400000.png"), jpg, { contentType: "image/png" }));
  });

  it("refuses other names and guest sessions", async () => {
    const s = user("shop1");
    await assertFails(uploadBytes(ref(s, "sellers/shop1/kyc/movie-1.jpg"), jpg, meta));
    await assertFails(uploadBytes(ref(s, "sellers/shop1/kyc/selfie.jpg"), jpg, meta));
    await assertFails(uploadBytes(ref(s, "sellers/shop1/kyc/shopPhoto9-1.jpg"), jpg, meta));
    await assertFails(uploadBytes(ref(user("shop1", "anonymous"), "sellers/shop1/kyc/selfie-1.jpg"), jpg, meta));
    await assertFails(uploadBytes(ref(user("guest", "anonymous"), "riders/guest/kyc/selfie.jpg"), jpg, meta));
    await assertSucceeds(uploadBytes(ref(user("ravi"), "riders/ravi/kyc/selfie-1732262400000.jpg"), jpg, meta));
  });

  // Seeds a file as if it was already uploaded (rules off).
  const seed = (path: string) =>
    env.withSecurityRulesDisabled(async (ctx) => {
      await uploadBytes(ref(ctx.storage(), path), jpg, meta);
    });

  it("lets a rider add their own KYC files only", async () => {
    await assertSucceeds(uploadBytes(ref(user("ravi"), "riders/ravi/kyc/aadhaarFront-1732262400001.jpg"), jpg, meta));
    await assertFails(uploadBytes(ref(user("ravi"), "riders/asha/kyc/aadhaarFront-1732262400001.jpg"), jpg, meta));
    await assertFails(uploadBytes(ref(env.unauthenticatedContext().storage(), "riders/ravi/kyc/rc-1732262400001.jpg"), jpg, meta));
  });

  it("takes rider KYC named as the rider app and web portal name it, nothing else", async () => {
    const r = user("ravi");
    await assertSucceeds(uploadBytes(ref(r, "riders/ravi/kyc/drivingLicence-1732262400003.webp"), jpg, { contentType: "image/webp" }));
    await assertSucceeds(uploadBytes(ref(r, "riders/ravi/kyc/aadhaarBack-1732262400003.pdf"), jpg, { contentType: "application/pdf" }));
    await assertSucceeds(uploadBytes(ref(r, "riders/ravi/kyc/signature_1732262400003.png"), jpg, { contentType: "image/png" }));
    await assertFails(uploadBytes(ref(r, "riders/ravi/kyc/selfie.jpg"), jpg, meta));
    await assertFails(uploadBytes(ref(r, "riders/ravi/kyc/movie-1732262400003.jpg"), jpg, meta));
  });

  it("never replaces rider KYC evidence", async () => {
    await seed("riders/ravi/kyc/rc-1732262400002.jpg");
    await assertFails(uploadBytes(ref(user("ravi"), "riders/ravi/kyc/rc-1732262400002.jpg"), jpg, meta));
  });

  it("never replaces seller KYC evidence", async () => {
    await seed("sellers/shop1/kyc/fssaiCertificate-1732262400002.jpg");
    await assertFails(uploadBytes(ref(user("shop1"), "sellers/shop1/kyc/fssaiCertificate-1732262400002.jpg"), jpg, meta));
  });

  it("shows seller KYC to the owner and ops, not to the shop's staff logins", async () => {
    const path = "sellers/shop1/kyc/selfie-1732262400003.jpg";
    await seed(path);
    const staff = env
      .authenticatedContext("staff1", { sellerId: "shop1", sellerRole: "staff", firebase: { sign_in_provider: "password" } })
      .storage();
    const ops = env.authenticatedContext("ops1", { role: "ops", firebase: { sign_in_provider: "password" } }).storage();
    await assertFails(getMetadata(ref(staff, path)));
    await assertSucceeds(getMetadata(ref(user("shop1"), path)));
    await assertSucceeds(getMetadata(ref(ops, path)));
  });

  it("F2: anyone downloads seller / rider APKs; nobody writes them", async () => {
    const apk = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const apkMeta = { contentType: "application/vnd.android.package-archive" };
    await env.withSecurityRulesDisabled(async (ctx) => {
      await uploadBytes(ref(ctx.storage(), "releases/seller/12/zyppi-seller-1.3.0.apk"), apk, apkMeta);
      await uploadBytes(ref(ctx.storage(), "releases/rider/latest.apk"), apk, apkMeta);
      await uploadBytes(ref(ctx.storage(), "releases/customer/1/zyppi-customer-1.0.0.apk"), apk, apkMeta);
    });
    const anon = env.unauthenticatedContext().storage();
    await assertSucceeds(getMetadata(ref(anon, "releases/seller/12/zyppi-seller-1.3.0.apk")));
    await assertSucceeds(getMetadata(ref(anon, "releases/rider/latest.apk")));
    // Only the two partner apps.
    await assertFails(getMetadata(ref(anon, "releases/customer/1/zyppi-customer-1.0.0.apk")));
    const boss = env.authenticatedContext("boss", { role: "super_admin", admin: true, firebase: { sign_in_provider: "password" } }).storage();
    for (const s of [anon, user("ravi"), boss]) {
      await assertFails(uploadBytes(ref(s, "releases/seller/latest.apk"), apk, apkMeta));
      await assertFails(uploadBytes(ref(s, "releases/rider/99/zyppi-rider-9.9.9.apk"), apk, apkMeta));
      await assertFails(deleteObject(ref(s, "releases/rider/latest.apk")));
    }
  });

  it("refuses go-online selfies from guest sessions", async () => {
    await assertFails(uploadBytes(ref(user("guest", "anonymous"), "riders/guest/duty/1732262400000.jpg"), jpg, meta));
    await assertSucceeds(uploadBytes(ref(user("ravi"), "riders/ravi/duty/1732262400000.jpg"), jpg, meta));
    await assertFails(uploadBytes(ref(user("ravi"), "riders/ravi/duty/1732262400000.jpg"), jpg, meta));
  });

  // Batch 7 (B7-8): product photos are create-only, named {millis}.ext.
  it("takes a seller's product photo once, named as the Seller app names it; never overwrites", async () => {
    const shop = env.authenticatedContext("owner-s1", { sellerId: "s1", firebase: { sign_in_provider: "password" } }).storage();
    await assertSucceeds(uploadBytes(ref(shop, "sellers/s1/products/1732262400000.jpg"), jpg, meta));
    await assertSucceeds(uploadBytes(ref(shop, "sellers/s1/products/1732262400001.webp"), jpg, { contentType: "image/webp" }));
    await assertFails(uploadBytes(ref(shop, "sellers/s1/products/1732262400000.jpg"), jpg, meta));
    await assertFails(updateMetadata(ref(shop, "sellers/s1/products/1732262400000.jpg"), { cacheControl: "no-store" }));
    await assertFails(uploadBytes(ref(shop, "sellers/s1/products/photo.jpg"), jpg, meta));
    await assertFails(uploadBytes(ref(shop, "sellers/s1/products/1732262400002.gif"), jpg, { contentType: "image/gif" }));
    await assertFails(uploadBytes(ref(shop, "sellers/s2/products/1732262400003.jpg"), jpg, meta));
    await assertSucceeds(getMetadata(ref(env.unauthenticatedContext().storage(), "sellers/s1/products/1732262400000.jpg")));
  });

  // Audit R-5.
  it("refuses SVG and other image types in seller folders", async () => {
    const svg = { contentType: "image/svg+xml" };
    await assertFails(uploadBytes(ref(user("shop1"), "sellers/shop1/kyc/selfie-1732262400010.png"), jpg, svg));
    await assertFails(uploadBytes(ref(user("shop1"), "sellers/shop1/kyc/selfie-1732262400011.jpg"), jpg, { contentType: "image/gif" }));
    await assertSucceeds(uploadBytes(ref(user("shop1"), "sellers/shop1/kyc/gstCertificate-1732262400012.pdf"), jpg, { contentType: "application/pdf" }));
    const shop = env.authenticatedContext("owner-s1", { sellerId: "s1", firebase: { sign_in_provider: "password" } }).storage();
    await assertFails(uploadBytes(ref(shop, "sellers/s1/products/1732262400013.png"), jpg, svg));
  });

  it("takes KYC files only while the application can still be changed", async () => {
    // Never applied (no seller doc): e.g. a customer login.
    await assertFails(uploadBytes(ref(user("cust9"), "sellers/cust9/kyc/selfie-1732262400020.jpg"), jpg, meta));
    for (const status of ["changes_requested", "rejected", "deleted"]) {
      await sellerStatus("shop2", status);
      await assertSucceeds(uploadBytes(ref(user("shop2"), `sellers/shop2/kyc/selfie-17322624000${status.length}1.jpg`), jpg, meta));
    }
    for (const status of ["applied", "approved", "suspended"]) {
      await sellerStatus("shop2", status);
      await assertFails(uploadBytes(ref(user("shop2"), "sellers/shop2/kyc/selfie-1732262400030.jpg"), jpg, meta));
    }
  });

  it("takes product photos only from an approved shop", async () => {
    await sellerStatus("s3", "suspended");
    const s3 = env.authenticatedContext("owner-s3", { sellerId: "s3", firebase: { sign_in_provider: "password" } }).storage();
    await assertFails(uploadBytes(ref(s3, "sellers/s3/products/1732262400040.jpg"), jpg, meta));
    await sellerStatus("s3", "approved");
    await assertSucceeds(uploadBytes(ref(s3, "sellers/s3/products/1732262400041.jpg"), jpg, meta));
  });
});
