import { getStorage } from "firebase-admin/storage";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { checkApk, copyToLatest, latestPath, publishRelease, releasePath, restoreLatest, stagingPath } from "../../src/admin/releases";
import { APP_RELEASES_DOC, clearAppReleasesCache, getAppReleases } from "../../src/shared/app_version";
import { clearFeaturesCache, getFeatures } from "../../src/shared/features";
import { db } from "../../src/shared/firebase";
import type { Actor } from "../../src/shared/roles";
import { resetData } from "./fixtures";

// adminPublishRelease against the Storage + Firestore emulators (S4, S5).
// `npm test` starts only Auth + Firestore, so this suite skips there. Run:
//   firebase emulators:exec --only storage,firestore,auth --project demo-zyppi \
//     "npx vitest run test/emulator/releases_storage.test.ts"
const host = process.env.FIREBASE_STORAGE_EMULATOR_HOST;

const BUCKET = "demo-zyppi.appspot.com";
const boss: Actor = { uid: "boss", role: "super_admin", email: "boss@zyppi.in" };
const SHA = "d".repeat(64);
const CERT = "AB:".repeat(31) + "AB";
const apk = Buffer.from("PK\u0003\u0004 fake apk bytes for the emulator");

const input = (over: Record<string, unknown> = {}) => ({
  app: "seller",
  versionCode: 12,
  versionName: "1.3.0",
  minSupportedVersionCode: 10,
  minSupportedVersionName: "1.2.0",
  forceUpdate: false,
  rolloutPercent: 50,
  notes: { en: "Faster order alerts", bn: "দ্রুত অর্ডার" },
  certSha256: CERT,
  ...over,
});

describe.skipIf(!host)("adminPublishRelease with Storage (S4, S5)", () => {
  const bucket = () => getStorage().bucket(BUCKET);
  const upload = async (app: string, code: number, name: string, sha: string | null = SHA, cert: string | null = CERT, bytes = apk) =>
    bucket()
      .file(releasePath(app as "seller", code, name))
      .save(bytes, {
        resumable: false,
        metadata: {
          contentType: "application/vnd.android.package-archive",
          cacheControl: "public, max-age=31536000",
          metadata: { ...(sha ? { sha256: sha } : {}), ...(cert ? { certSha256: cert } : {}) },
        },
      });
  const staged = async (app: string) =>
    (await bucket().getFiles({ prefix: `releases/${app}/.publishing-` }))[0].map((f) => f.name);
  const publish = (over: Record<string, unknown> = {}, downloadBase?: string, afterCopy?: () => Promise<unknown>) =>
    publishRelease(boss, input(over), { bucketName: BUCKET, downloadBase, afterCopy });

  beforeEach(async () => {
    await resetData();
    clearAppReleasesCache();
    clearFeaturesCache();
    await bucket().deleteFiles({ prefix: "releases/" }).catch(() => undefined);
  });
  afterAll(() => {
    clearAppReleasesCache();
    clearFeaturesCache();
  });

  it("S5: writes config/appReleases, mirrors the minimum, copies latest.apk, audits", async () => {
    await db.doc("config/features").set({ minSellerAppVersion: "1.0.0", placesSearch: false });
    await upload("seller", 12, "1.3.0");
    const r = await publish();
    expect(r).toMatchObject({ latestVersionCode: 12, sha256: SHA, sizeBytes: apk.length, certSha256: "ab".repeat(32) });

    const doc = (await db.doc(APP_RELEASES_DOC).get()).data()!;
    expect(doc.seller).toMatchObject({
      latestVersionCode: 12,
      latestVersionName: "1.3.0",
      minSupportedVersionCode: 10,
      minSupportedVersionName: "1.2.0",
      forceUpdate: false,
      sha256: SHA,
      sizeBytes: apk.length,
      certSha256: "ab".repeat(32),
      releaseNotes: { en: "Faster order alerts", bn: "দ্রুত অর্ডার", hi: "", pa: "" },
      rolloutPercent: 50,
      publishedBy: "boss",
    });
    expect(doc.seller.publishedAt).toBeDefined();
    expect(doc.seller.apkUrl).toBe(
      `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent("releases/seller/12/zyppi-seller-1.3.0.apk")}?alt=media`,
    );
    expect(doc.serverEnforce).toBeUndefined();
    expect((await getAppReleases()).serverEnforce).toEqual({ seller: false, rider: false });

    // Older builds keep gating on config/features; other fields untouched.
    const features = await getFeatures();
    expect(features.minSellerAppVersion).toBe("1.2.0");
    expect(features.placesSearch).toBe(false);
    expect(features.minRiderAppVersion).toBeNull();

    const [meta] = await bucket().file(latestPath("seller")).getMetadata();
    expect(meta.cacheControl).toBe("no-cache");
    expect(meta.metadata?.sha256).toBe(SHA);
    expect(meta.metadata?.certSha256).toBe("ab".repeat(32));
    expect(Number(meta.size)).toBe(apk.length);
    const [bytes] = await bucket().file(latestPath("seller")).download();
    expect(bytes.equals(apk)).toBe(true);

    const audit = await db.collection("auditLogs").where("action", "==", "release.publish").get();
    expect(audit.size).toBe(1);
    expect(audit.docs[0].data()).toMatchObject({
      actorUid: "boss",
      role: "super_admin",
      target: "config/appReleases#seller",
      before: { release: null, minSellerAppVersion: "1.0.0" },
      after: { release: { latestVersionCode: 12, sha256: SHA }, minSellerAppVersion: "1.2.0" },
    });
  });

  it("S5: a newer build replaces latest; the same build can be published again (notes, rollout)", async () => {
    await upload("rider", 30, "2.0.0");
    await publishRelease(boss, input({ app: "rider", versionCode: 30, versionName: "2.0.0", minSupportedVersionCode: 30 }), {
      bucketName: BUCKET,
    });
    await publishRelease(
      boss,
      input({ app: "rider", versionCode: 30, versionName: "2.0.0", minSupportedVersionCode: 30, rolloutPercent: 100, forceUpdate: true }),
      { bucketName: BUCKET },
    );
    const doc = (await db.doc(APP_RELEASES_DOC).get()).data()!;
    expect(doc.rider).toMatchObject({ latestVersionCode: 30, rolloutPercent: 100, forceUpdate: true });
    expect(doc.seller).toBeUndefined();
    expect((await getFeatures()).minRiderAppVersion).toBe("1.2.0");
    await upload("rider", 31, "2.0.1", "e".repeat(64));
    await publishRelease(boss, input({ app: "rider", versionCode: 31, versionName: "2.0.1" }), { bucketName: BUCKET });
    const [meta] = await bucket().file(latestPath("rider")).getMetadata();
    expect(meta.metadata?.sha256).toBe("e".repeat(64));
    expect((await db.doc(APP_RELEASES_DOC).get()).get("rider.latestVersionCode")).toBe(31);
  });

  it("S4: a missing object is APK_NOT_FOUND", async () => {
    await expect(publish()).rejects.toMatchObject({ code: "not-found", message: "APK_NOT_FOUND" });
    // Uploaded under another name: still not found.
    await upload("seller", 12, "1.3.1");
    await expect(publish()).rejects.toMatchObject({ message: "APK_NOT_FOUND" });
  });

  it("S4: an object without the sha256 metadata is NO_SHA256", async () => {
    await upload("seller", 12, "1.3.0", null);
    await expect(publish()).rejects.toMatchObject({ code: "failed-precondition", message: "NO_SHA256" });
    await upload("seller", 12, "1.3.0", "not-a-hash");
    await expect(publish()).rejects.toMatchObject({ message: "NO_SHA256" });
  });

  it("S4: a lower versionCode, or the same code with another file, is refused", async () => {
    await upload("seller", 12, "1.3.0");
    await publish();
    await upload("seller", 11, "1.2.9");
    await expect(publish({ versionCode: 11, versionName: "1.2.9" })).rejects.toMatchObject({
      code: "failed-precondition",
      message: "VERSION_NOT_NEWER",
    });
    await upload("seller", 12, "1.3.0", "f".repeat(64));
    await expect(publish()).rejects.toMatchObject({ code: "failed-precondition", message: "SAME_VERSION_DIFFERENT_FILE" });
    expect((await db.doc(APP_RELEASES_DOC).get()).get("seller.sha256")).toBe(SHA);
  });

  it("S4: min above the build is refused before anything is read or written", async () => {
    await upload("seller", 12, "1.3.0");
    await expect(publish({ minSupportedVersionCode: 13 })).rejects.toMatchObject({ code: "invalid-argument", message: "BAD_MIN_VERSION_CODE" });
    expect((await db.doc(APP_RELEASES_DOC).get()).exists).toBe(false);
  });

  it("S4: a download URL off the allowlist is BAD_HOST; nothing written or copied", async () => {
    await upload("seller", 12, "1.3.0");
    await expect(publish({}, "https://evil.example.com")).rejects.toMatchObject({ code: "failed-precondition", message: "BAD_HOST" });
    await expect(publish({}, "http://firebasestorage.googleapis.com")).rejects.toMatchObject({ message: "BAD_HOST" });
    expect((await db.doc(APP_RELEASES_DOC).get()).exists).toBe(false);
    expect((await bucket().file(latestPath("seller")).exists())[0]).toBe(false);
    expect((await db.collection("auditLogs").get()).size).toBe(0);
  });
  it("cert: comes from the object's metadata; missing is NO_CERT_SHA256; a sent one must match", async () => {
    await upload("seller", 12, "1.3.0", SHA, null);
    await expect(publish({ certSha256: undefined })).rejects.toMatchObject({ code: "failed-precondition", message: "NO_CERT_SHA256" });
    await upload("seller", 12, "1.3.0", SHA, "zz");
    await expect(publish({ certSha256: undefined })).rejects.toMatchObject({ message: "NO_CERT_SHA256" });
    await upload("seller", 12, "1.3.0");
    await expect(publish({ certSha256: "e".repeat(64) })).rejects.toMatchObject({ message: "CERT_SHA256_MISMATCH" });
    // Not sent at all: the metadata is used.
    const r = await publish({ certSha256: undefined });
    expect(r.certSha256).toBe("ab".repeat(32));
  });

  it("CERT_CHANGED: another signing certificate is refused; allowCertChange publishes it and audits the override", async () => {
    await upload("rider", 30, "2.0.0");
    await publish({ app: "rider", versionCode: 30, versionName: "2.0.0" });
    const other = "C1".repeat(32);
    await upload("rider", 31, "2.0.1", "e".repeat(64), other);
    await expect(publish({ app: "rider", versionCode: 31, versionName: "2.0.1", certSha256: undefined })).rejects.toMatchObject({
      code: "failed-precondition",
      message: "CERT_CHANGED",
    });
    // Nothing moved.
    expect((await db.doc(APP_RELEASES_DOC).get()).get("rider.latestVersionCode")).toBe(30);
    expect((await bucket().file(latestPath("rider")).getMetadata())[0].metadata?.sha256).toBe(SHA);
    await publish({ app: "rider", versionCode: 31, versionName: "2.0.1", certSha256: undefined, allowCertChange: true });
    expect((await db.doc(APP_RELEASES_DOC).get()).get("rider.certSha256")).toBe("c1".repeat(32));
    const audit = (await db.collection("auditLogs").where("action", "==", "release.publish").get()).docs.map((d) => d.data());
    const override = audit.find((a) => a.after.release.latestVersionCode === 31)!;
    expect(override.after.certChange).toEqual({ from: "ab".repeat(32), to: "c1".repeat(32), allowCertChange: true });
    expect(audit.find((a) => a.after.release.latestVersionCode === 30)!.after.certChange).toBeUndefined();
  });

  it("D2: VERSION_NAME_DOWN compares x.y.z numerically (the 1.10.0 typo case)", async () => {
    await upload("seller", 40, "1.10.0");
    await publish({ versionCode: 40, versionName: "1.10.0" });
    // Typo: 1.9.1 under a higher code reads as newer as text, but is lower.
    await upload("seller", 41, "1.9.1", "e".repeat(64));
    await expect(publish({ versionCode: 41, versionName: "1.9.1" })).rejects.toMatchObject({
      code: "failed-precondition",
      message: "VERSION_NAME_DOWN",
    });
    // The same name under a higher code (hotfix build) is fine.
    await upload("seller", 42, "1.10.0", "f".repeat(64));
    await expect(publish({ versionCode: 42, versionName: "1.10.0" })).resolves.toMatchObject({ latestVersionCode: 42 });
  });

  it("D2: 1.10.0 is above 1.9.0 (no false refusal); MIN_NAME_ABOVE_LATEST", async () => {
    await upload("seller", 40, "1.9.0");
    await publish({ versionCode: 40, versionName: "1.9.0", minSupportedVersionName: "1.2.0" });
    await upload("seller", 41, "1.10.0", "e".repeat(64));
    await expect(
      publish({ versionCode: 41, versionName: "1.10.0", minSupportedVersionCode: 40, minSupportedVersionName: "1.9.0" }),
    ).resolves.toMatchObject({
      latestVersionName: "1.10.0",
    });
    await expect(publish({ versionCode: 41, versionName: "1.10.0", minSupportedVersionCode: 40, minSupportedVersionName: "1.11.0" })).rejects.toMatchObject({
      code: "invalid-argument",
      message: "MIN_NAME_ABOVE_LATEST",
    });
  });

  it("D2: a min name that moves against the min code is MIN_NAME_CONTRADICTS_CODE", async () => {
    await upload("seller", 12, "1.3.0");
    await publish({ minSupportedVersionCode: 10, minSupportedVersionName: "1.2.0" });
    await upload("seller", 13, "1.3.1", "e".repeat(64));
    // Code up, name down.
    await expect(publish({ versionCode: 13, versionName: "1.3.1", minSupportedVersionCode: 11, minSupportedVersionName: "1.1.0" })).rejects.toMatchObject({
      code: "failed-precondition",
      message: "MIN_NAME_CONTRADICTS_CODE",
    });
    // Same code, different name.
    await expect(publish({ versionCode: 13, versionName: "1.3.1", minSupportedVersionCode: 10, minSupportedVersionName: "1.3.0" })).rejects.toMatchObject({
      message: "MIN_NAME_CONTRADICTS_CODE",
    });
    // Code up with the same name (a hotfix minimum) and code up with name up: fine.
    await expect(publish({ versionCode: 13, versionName: "1.3.1", minSupportedVersionCode: 11, minSupportedVersionName: "1.2.0" })).resolves.toBeDefined();
    await upload("seller", 14, "1.3.2", "f".repeat(64));
    await expect(publish({ versionCode: 14, versionName: "1.3.2", minSupportedVersionCode: 13, minSupportedVersionName: "1.3.1" })).resolves.toBeDefined();
  });

  it("generation pin: latest.apk is copied from the checked generation; a replaced object is APK_CHANGED", async () => {
    await upload("seller", 12, "1.3.0");
    const path = releasePath("seller", 12, "1.3.0");
    const checked = await checkApk(bucket(), path);
    // Replaced after the check (another file under the same name).
    await upload("seller", 12, "1.3.0", "e".repeat(64), CERT, Buffer.from("PK other bytes"));
    await expect(copyToLatest(bucket(), "seller", checked, { versionCode: 12, versionName: "1.3.0" })).rejects.toMatchObject({
      code: "aborted",
      message: "APK_CHANGED",
    });
    expect((await bucket().file(latestPath("seller")).exists())[0]).toBe(false);
    // The current generation copies, with its own bytes.
    const fresh = await checkApk(bucket(), path);
    expect(fresh.generation).not.toBe(checked.generation);
    await copyToLatest(bucket(), "seller", fresh, { versionCode: 12, versionName: "1.3.0" });
    const [meta] = await bucket().file(latestPath("seller")).getMetadata();
    expect(meta.metadata?.sourceGeneration).toBe(fresh.generation);
    expect((await bucket().file(latestPath("seller")).download())[0].toString()).toBe("PK other bytes");
    // This call's staging objects are removed either way.
    expect(await staged("seller")).toEqual([]);
  });
  it("staging names are per call: concurrent copies each land whole and clean up only their own", async () => {
    await upload("seller", 12, "1.3.0");
    await upload("seller", 13, "1.3.1", "e".repeat(64), CERT, Buffer.from("PK build 13"));
    const a = await checkApk(bucket(), releasePath("seller", 12, "1.3.0"));
    const b = await checkApk(bucket(), releasePath("seller", 13, "1.3.1"));
    await Promise.all([
      copyToLatest(bucket(), "seller", a, { versionCode: 12, versionName: "1.3.0" }),
      copyToLatest(bucket(), "seller", b, { versionCode: 13, versionName: "1.3.1" }),
    ]);
    const [meta] = await bucket().file(latestPath("seller")).getMetadata();
    const [bytes] = await bucket().file(latestPath("seller")).download();
    // Whichever finished last, latest.apk's bytes and metadata are the same build.
    expect(bytes.equals(meta.metadata?.versionCode === "12" ? apk : Buffer.from("PK build 13"))).toBe(true);
    expect(meta.metadata?.sha256).toBe(meta.metadata?.versionCode === "12" ? SHA : "e".repeat(64));
    expect(await staged("seller")).toEqual([]);
    expect(stagingPath("seller", "x")).toBe("releases/seller/.publishing-x.apk");
  });

  it("a refused config transaction puts latest.apk back on the published build", async () => {
    await upload("seller", 12, "1.3.0");
    await publish();
    await upload("seller", 13, "1.3.1", "e".repeat(64), CERT, Buffer.from("PK build 13"));
    await upload("seller", 14, "1.3.2", "f".repeat(64), CERT, Buffer.from("PK build 14"));
    // Another super_admin publishes 14 while this call (13) is between its copy and its transaction.
    await expect(
      publish({ versionCode: 13, versionName: "1.3.1" }, undefined, () => publish({ versionCode: 14, versionName: "1.3.2" })),
    ).rejects.toMatchObject({ code: "failed-precondition", message: "VERSION_NOT_NEWER" });
    expect((await db.doc(APP_RELEASES_DOC).get()).get("seller.latestVersionCode")).toBe(14);
    const [meta] = await bucket().file(latestPath("seller")).getMetadata();
    expect(meta.metadata?.sha256).toBe("f".repeat(64));
    expect((await bucket().file(latestPath("seller")).download())[0].toString()).toBe("PK build 14");
    expect(await staged("seller")).toEqual([]);
  });

  it("restoreLatest removes latest.apk when nothing is published", async () => {
    await upload("rider", 5, "1.0.0");
    const a = await checkApk(bucket(), releasePath("rider", 5, "1.0.0"));
    await copyToLatest(bucket(), "rider", a, { versionCode: 5, versionName: "1.0.0" });
    expect(await restoreLatest(bucket(), "rider")).toBe("removed");
    expect((await bucket().file(latestPath("rider")).exists())[0]).toBe(false);
  });
});
