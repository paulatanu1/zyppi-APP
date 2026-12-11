import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RulesTestEnvironment, assertFails, assertSucceeds, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { getMetadata, ref, uploadBytes } from "firebase/storage";
import { afterAll, beforeAll, describe, it } from "vitest";

// Needs the Storage emulator, which `npm test` doesn't start. Run with:
//   firebase emulators:exec --only storage --project demo-zyppi \
//     "npx vitest run test/emulator/storage_rules.test.ts"
const host = process.env.FIREBASE_STORAGE_EMULATOR_HOST;

describe.skipIf(!host)("storage.rules KYC folders", () => {
  let env: RulesTestEnvironment;
  const jpg = new Uint8Array([0xff, 0xd8, 0xff]);
  const meta = { contentType: "image/jpeg" };
  const user = (uid: string, provider = "password") =>
    env.authenticatedContext(uid, { firebase: { sign_in_provider: provider } }).storage();

  beforeAll(async () => {
    const [h, port] = host!.split(":");
    env = await initializeTestEnvironment({
      projectId: "demo-zyppi-storage",
      storage: { rules: readFileSync(join(__dirname, "..", "..", "..", "storage.rules"), "utf8"), host: h, port: Number(port) },
    });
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

  it("refuses go-online selfies from guest sessions", async () => {
    await assertFails(uploadBytes(ref(user("guest", "anonymous"), "riders/guest/duty/1732262400000.jpg"), jpg, meta));
    await assertSucceeds(uploadBytes(ref(user("ravi"), "riders/ravi/duty/1732262400000.jpg"), jpg, meta));
    await assertFails(uploadBytes(ref(user("ravi"), "riders/ravi/duty/1732262400000.jpg"), jpg, meta));
  });
});
