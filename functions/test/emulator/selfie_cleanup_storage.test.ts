import { getStorage } from "firebase-admin/storage";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DUTY_SELFIE_RETENTION_MS, purgeOldDutySelfies } from "../../src/dispatch/selfie_cleanup";
import { db } from "../../src/shared/firebase";

// D5 (Batch 7 amendment): the nightly duty-selfie cleanup against the
// Storage emulator. Needs `npm run test:storage` (npm test skips it).
const host = process.env.FIREBASE_STORAGE_EMULATOR_HOST;
const BUCKET = "demo-zyppi.appspot.com";

describe.skipIf(!host)("purgeOldDutySelfies (Storage emulator)", () => {
  const bucket = () => getStorage().bucket(BUCKET);
  const jpg = Buffer.from([0xff, 0xd8, 0xff]);
  const put = (name: string) => bucket().file(name).save(jpg, { contentType: "image/jpeg" });
  const exists = async (name: string) => (await bucket().file(name).exists())[0];
  // The classes firebase-admin really uses (the test's own import of
  // @google-cloud/storage can be a different module copy).
  const bucketProto = () => Object.getPrototypeOf(bucket()) as { getFiles: (...a: unknown[]) => Promise<unknown> };
  const fileProto = () => Object.getPrototypeOf(bucket().file("x")) as { delete: (...a: unknown[]) => Promise<unknown> };
  // Every file is uploaded "now"; running the cleanup 91 days ahead makes
  // them all 91 days old: the same age for the selfie and the KYC file.
  const later = () => Date.now() + DUTY_SELFIE_RETENTION_MS + 86_400_000;

  const files = [
    "riders/r1/duty/1732262400000.jpg",
    "riders/r1/duty/1732262400001.jpg",
    "riders/r2/duty/1732262400002.jpg",
    "riders/r1/kyc/selfie-1732262400000.jpg",
    "riders/r1/kyc/aadhaarFront-1732262400000.jpg",
    "riders/r2/kyc/signature_1732262400000.png",
    "sellers/s1/products/1732262400000.jpg",
  ];

  beforeEach(async () => {
    await bucket().deleteFiles({ prefix: "riders/" }).catch(() => undefined);
    await bucket().deleteFiles({ prefix: "sellers/" }).catch(() => undefined);
    await db.doc("cleanupState/dutySelfies").delete();
    for (const f of files) await put(f);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await bucket().deleteFiles({ prefix: "riders/" }).catch(() => undefined);
    await bucket().deleteFiles({ prefix: "sellers/" }).catch(() => undefined);
  });

  it("keeps everything younger than 90 days", async () => {
    const r = await purgeOldDutySelfies({ bucketName: BUCKET });
    expect(r).toMatchObject({ riders: 2, scanned: 3, deleted: 0, failed: 0, resumeAfter: null });
    for (const f of files) expect(await exists(f)).toBe(true);
  });

  it("deletes duty selfies past 90 days; KYC files of the same age and other folders survive", async () => {
    const r = await purgeOldDutySelfies({ bucketName: BUCKET, nowMs: later() });
    expect(r).toMatchObject({ riders: 2, scanned: 3, deleted: 3, resumeAfter: null });
    for (const f of files.filter((n) => n.includes("/duty/"))) expect(await exists(f)).toBe(false);
    for (const f of files.filter((n) => !n.includes("/duty/"))) expect(await exists(f)).toBe(true);
    const state = (await db.doc("cleanupState/dutySelfies").get()).data()!;
    expect(state.startAfter).toBeNull();
  });

  it("stops at the time budget and resumes after the last finished rider", async () => {
    const stopped = await purgeOldDutySelfies({ bucketName: BUCKET, nowMs: later(), budgetMs: -1 });
    expect(stopped).toMatchObject({ riders: 0, deleted: 0, resumeAfter: null });
    // Resume after r1: only r2's folder is cleaned.
    const r = await purgeOldDutySelfies({ bucketName: BUCKET, nowMs: later(), startAfter: "riders/r1/" });
    expect(r).toMatchObject({ riders: 1, deleted: 1 });
    expect(await exists("riders/r1/duty/1732262400000.jpg")).toBe(true);
    expect(await exists("riders/r2/duty/1732262400002.jpg")).toBe(false);
    expect(await exists("riders/r2/kyc/signature_1732262400000.png")).toBe(true);
  });

  it("QA D-9: resuming starts the listing after the cursor folder, without skipping a look-alike (r10)", async () => {
    await put("riders/r10/duty/1732262400003.jpg");
    const r = await purgeOldDutySelfies({ bucketName: BUCKET, nowMs: later(), startAfter: "riders/r1/" });
    expect(r).toMatchObject({ riders: 2, deleted: 2, failed: 0, resumeAfter: null });
    expect(await exists("riders/r1/duty/1732262400000.jpg")).toBe(true);
    expect(await exists("riders/r10/duty/1732262400003.jpg")).toBe(false);
    expect(await exists("riders/r2/duty/1732262400002.jpg")).toBe(false);
    // The rider-folder listing itself is asked to start there (GCS honours
    // startOffset; the emulator ignores it, so the result above is checked too).
    const spy = vi.spyOn(bucketProto(), "getFiles");
    await purgeOldDutySelfies({ bucketName: BUCKET, nowMs: later(), startAfter: "riders/r1/" });
    expect(spy.mock.calls[0][0]).toMatchObject({ prefix: "riders/", delimiter: "/", startOffset: "riders/r10" });
  });

  it("QA D-9: a failed delete is counted and the rest still go", async () => {
    const real = fileProto().delete;
    vi.spyOn(fileProto(), "delete").mockImplementation(function (this: { name: string }, ...args: unknown[]) {
      if (this.name === "riders/r1/duty/1732262400000.jpg") return Promise.reject(new Error("boom"));
      return (real as (...a: unknown[]) => Promise<unknown>).apply(this, args);
    } as never);
    const r = await purgeOldDutySelfies({ bucketName: BUCKET, nowMs: later() });
    expect(r).toMatchObject({ riders: 2, scanned: 3, deleted: 2, failed: 1, resumeAfter: null });
    expect(await exists("riders/r1/duty/1732262400000.jpg")).toBe(true);
    expect(await exists("riders/r1/duty/1732262400001.jpg")).toBe(false);
    expect(await exists("riders/r2/duty/1732262400002.jpg")).toBe(false);
    expect((await db.doc("cleanupState/dutySelfies").get()).get("lastResult")).toMatchObject({ failed: 1 });
  });

  it("QA D-9: a listing error still saves the cursor (after the last finished rider) and fails the run", async () => {
    const real = bucketProto().getFiles;
    vi.spyOn(bucketProto(), "getFiles").mockImplementation(function (this: unknown, ...args: unknown[]) {
      const q = args[0] as { prefix?: string };
      if (q?.prefix === "riders/r2/duty/") return Promise.reject(new Error("listing down"));
      return (real as (...a: unknown[]) => Promise<unknown>).apply(this, args);
    } as never);
    await expect(purgeOldDutySelfies({ bucketName: BUCKET, nowMs: later() })).rejects.toThrow("listing down");
    const state = (await db.doc("cleanupState/dutySelfies").get()).data()!;
    expect(state.startAfter).toBe("riders/r1/");
    expect(state.lastResult).toMatchObject({ riders: 2, deleted: 2 });
    expect(await exists("riders/r2/duty/1732262400002.jpg")).toBe(true);
  });
});
