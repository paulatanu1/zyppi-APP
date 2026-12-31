import { randomUUID } from "node:crypto";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { logger } from "firebase-functions";
import { HttpsError, onCall } from "firebase-functions/https";
import {
  APP_RELEASES_DOC,
  type AppRelease,
  HEX_SHA256,
  MAX_VERSION_CODE,
  type PartnerApp,
  RELEASE_NOTE_LANGS,
  type ReleaseNotes,
  VERSION_NAME,
  clearAppReleasesCache,
  compareVersionNames,
  isAllowedReleaseUrl,
  isPartnerApp,
  parseAppReleases,
} from "../shared/app_version";
import { writeAudit } from "../shared/audit";
import { FEATURES_DOC, clearFeaturesCache } from "../shared/features";
import { db } from "../shared/firebase";
import { takeRiderOfflineIfIdle } from "../dispatch/presence";
import { SELLERS } from "../marketplace/model";
import { setShopOnline } from "../marketplace/sellers";
import { RIDERS } from "../riders/model";
import { type Actor, requireRole } from "../shared/roles";

type Bucket = ReturnType<ReturnType<typeof getStorage>["bucket"]>;

/**
 * Website APK releases (Batch 6S §2.3). The release script uploads the
 * signed APK to releases/{app}/{versionCode}/zyppi-{app}-{versionName}.apk
 * with custom metadata `sha256` (the file) and `certSha256` (the signing
 * certificate); a super_admin then publishes it here.
 * Never uploads or builds anything itself.
 */

/** config/features field the older builds gate on (x.y.z). */
export const FEATURES_MIN_KEY: Record<PartnerApp, "minSellerAppVersion" | "minRiderAppVersion"> = {
  seller: "minSellerAppVersion",
  rider: "minRiderAppVersion",
};

export const MAX_NOTE_LENGTH = 1000;

/** The immutable versioned object of a build. */
export const releasePath = (app: PartnerApp, versionCode: number, versionName: string) =>
  `releases/${app}/${versionCode}/zyppi-${app}-${versionName}.apk`;

/** The stable copy the website's /download/{app} redirect points at. */
export const latestPath = (app: PartnerApp) => `releases/${app}/latest.apk`;

/** Public by storage.rules (releases/**), so no download token is needed. */
export const DEFAULT_DOWNLOAD_BASE = "https://firebasestorage.googleapis.com";

export function downloadUrl(bucket: string, path: string, base = DEFAULT_DOWNLOAD_BASE): string {
  return `${base}/v0/b/${bucket}/o/${encodeURIComponent(path)}?alt=media`;
}

export interface PublishInput {
  app: PartnerApp;
  versionCode: number;
  versionName: string;
  minSupportedVersionCode: number;
  minSupportedVersionName: string;
  forceUpdate: boolean;
  rolloutPercent: number;
  notes: ReleaseNotes;
  /**
   * Optional cross-check only: the source of truth is the object's
   * `certSha256` metadata (set by the release script). When sent, it must
   * match it (CERT_SHA256_MISMATCH).
   */
  certSha256: string | null;
  /** Publishing under a different signing certificate than the previous release. Audited. */
  allowCertChange: boolean;
}

type Refusal = "invalid-argument" | "failed-precondition" | "not-found" | "aborted";

function refuse(code: Refusal, reason: string, details?: Record<string, unknown>): never {
  throw new HttpsError(code, reason, details);
}

const isCode = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_VERSION_CODE;

/**
 * A SHA-256 as plain lowercase hex, or "" when it isn't one. apksigner
 * prints plain hex, keytool colon-separated pairs: both are taken.
 */
export function normalizeSha256(v: unknown): string {
  if (typeof v !== "string") return "";
  const hex = v.trim().replace(/:/g, "").toLowerCase();
  return HEX_SHA256.test(hex) ? hex : "";
}

/** Each problem has its own code, so the admin page can say what's wrong. */
export function readPublishInput(raw: unknown): PublishInput {
  const d = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  if (!isPartnerApp(d.app)) refuse("invalid-argument", "BAD_APP");
  if (!isCode(d.versionCode)) refuse("invalid-argument", "BAD_VERSION_CODE");
  if (typeof d.versionName !== "string" || !VERSION_NAME.test(d.versionName)) refuse("invalid-argument", "BAD_VERSION_NAME");
  if (!isCode(d.minSupportedVersionCode) || d.minSupportedVersionCode > d.versionCode) {
    refuse("invalid-argument", "BAD_MIN_VERSION_CODE");
  }
  if (typeof d.minSupportedVersionName !== "string" || !VERSION_NAME.test(d.minSupportedVersionName)) {
    refuse("invalid-argument", "BAD_MIN_VERSION_NAME");
  }
  // Numeric x.y.z: 1.10.0 is above 1.9.0 (a text compare says otherwise).
  if (compareVersionNames(d.minSupportedVersionName, d.versionName) > 0) {
    refuse("invalid-argument", "MIN_NAME_ABOVE_LATEST");
  }
  if (typeof d.forceUpdate !== "boolean") refuse("invalid-argument", "BAD_FORCE_UPDATE");
  const rollout = d.rolloutPercent;
  if (typeof rollout !== "number" || !Number.isInteger(rollout) || rollout < 0 || rollout > 100) {
    refuse("invalid-argument", "BAD_ROLLOUT");
  }
  const notesRaw = d.notes ?? {};
  if (typeof notesRaw !== "object" || Array.isArray(notesRaw)) refuse("invalid-argument", "BAD_NOTES");
  const notes = {} as ReleaseNotes;
  for (const [k, v] of Object.entries(notesRaw as Record<string, unknown>)) {
    if (!(RELEASE_NOTE_LANGS as readonly string[]).includes(k) || typeof v !== "string" || v.length > MAX_NOTE_LENGTH) {
      refuse("invalid-argument", "BAD_NOTES");
    }
  }
  for (const l of RELEASE_NOTE_LANGS) notes[l] = ((notesRaw as Record<string, string>)[l] ?? "").trim();
  let cert: string | null = null;
  if (d.certSha256 !== undefined && d.certSha256 !== null) {
    cert = normalizeSha256(d.certSha256);
    if (!cert) refuse("invalid-argument", "BAD_CERT_SHA256");
  }
  if (d.allowCertChange !== undefined && typeof d.allowCertChange !== "boolean") {
    refuse("invalid-argument", "BAD_ALLOW_CERT_CHANGE");
  }
  return {
    app: d.app,
    versionCode: d.versionCode,
    versionName: d.versionName,
    minSupportedVersionCode: d.minSupportedVersionCode,
    minSupportedVersionName: d.minSupportedVersionName,
    forceUpdate: d.forceUpdate,
    rolloutPercent: rollout,
    notes,
    certSha256: cert,
    allowCertChange: d.allowCertChange === true,
  };
}

const sign = (n: number) => (n > 0 ? 1 : n < 0 ? -1 : 0);

/**
 * Checks a build against the published one (none: anything goes):
 * - VERSION_NOT_NEWER: a lower versionCode;
 * - SAME_VERSION_DIFFERENT_FILE: the same code again with another file
 *   (the same file again is fine: new notes, rollout, min);
 * - VERSION_NAME_DOWN: a versionName below the published one;
 * - MIN_NAME_CONTRADICTS_CODE: the min name moves the other way from the
 *   min code (or changes while the code stays);
 * - CERT_CHANGED: another signing certificate, unless `allowCertChange`.
 * Returns whether the certificate changed (for the audit).
 */
export function assertAgainstPrevious(
  current: AppRelease | null,
  next: Pick<PublishInput, "versionCode" | "versionName" | "minSupportedVersionCode" | "minSupportedVersionName" | "allowCertChange"> & {
    sha256: string;
    certSha256: string;
  },
): { certChanged: boolean } {
  if (!current) return { certChanged: false };
  if (next.versionCode < current.latestVersionCode) refuse("failed-precondition", "VERSION_NOT_NEWER");
  if (next.versionCode === current.latestVersionCode && next.sha256 !== current.sha256) {
    refuse("failed-precondition", "SAME_VERSION_DIFFERENT_FILE");
  }
  if (VERSION_NAME.test(current.latestVersionName) && compareVersionNames(next.versionName, current.latestVersionName) < 0) {
    refuse("failed-precondition", "VERSION_NAME_DOWN");
  }
  if (VERSION_NAME.test(current.minSupportedVersionName)) {
    const byName = sign(compareVersionNames(next.minSupportedVersionName, current.minSupportedVersionName));
    const byCode = sign(next.minSupportedVersionCode - current.minSupportedVersionCode);
    if (byName !== 0 && byName !== byCode) refuse("failed-precondition", "MIN_NAME_CONTRADICTS_CODE");
  }
  const previousCert = normalizeSha256(current.certSha256);
  const certChanged = previousCert !== "" && previousCert !== next.certSha256;
  if (certChanged && !next.allowCertChange) {
    refuse("failed-precondition", "CERT_CHANGED", { previous: previousCert, uploaded: next.certSha256 });
  }
  return { certChanged };
}

/** Test seams: the emulator bucket, a download host to check the allowlist, a race. */
export interface PublishDeps {
  bucketName?: string;
  downloadBase?: string;
  /** Runs after latest.apk moved, before the config transaction (tests only). */
  afterCopy?: () => Promise<unknown>;
}

/** What publish checked on the uploaded object. */
export interface CheckedApk {
  path: string;
  /** The object generation the metadata below was read from. */
  generation: string;
  sha256: string;
  certSha256: string;
  sizeBytes: number;
  /** Content hashes GCS keeps for that generation (base64), to verify copies. */
  md5Hash: string | null;
  crc32c: string | null;
}

/**
 * One custom-metadata value, with the key matched case-insensitively (exact
 * key first). Upload tools differ on case: gsutil's x-goog-meta-* headers can
 * arrive lowercased ("certsha256"), gcloud storage keeps "certSha256".
 */
export function customMetadataValue(metadata: unknown, key: string): unknown {
  if (!metadata || typeof metadata !== "object") return undefined;
  const m = metadata as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(m, key)) return m[key];
  const wanted = key.toLowerCase();
  const found = Object.keys(m).find((k) => k.toLowerCase() === wanted);
  return found === undefined ? undefined : m[found];
}

/** Reads and checks the uploaded object (exists, sha256, cert, size). */
export async function checkApk(bucket: Bucket, path: string): Promise<CheckedApk> {
  const file = bucket.file(path);
  const [exists] = await file.exists();
  if (!exists) refuse("not-found", "APK_NOT_FOUND");
  const [meta] = await file.getMetadata();
  const sha256 = normalizeSha256(customMetadataValue(meta.metadata, "sha256"));
  if (!sha256) refuse("failed-precondition", "NO_SHA256");
  const certSha256 = normalizeSha256(customMetadataValue(meta.metadata, "certSha256"));
  if (!certSha256) refuse("failed-precondition", "NO_CERT_SHA256");
  const sizeBytes = Number(meta.size);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) refuse("failed-precondition", "APK_EMPTY");
  if (meta.generation === undefined || meta.generation === null) refuse("failed-precondition", "APK_NOT_FOUND");
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    path,
    generation: String(meta.generation),
    sha256,
    certSha256,
    sizeBytes,
    md5Hash: text(meta.md5Hash),
    crc32c: text(meta.crc32c),
  };
}

/**
 * Where one publish call stages the checked build before it becomes
 * latest.apk. Unique per call, so concurrent publishes never read or
 * delete each other's staging object.
 */
export const stagingPath = (app: PartnerApp, id: string) => `releases/${app}/.publishing-${id}.apk`;

/** Same bytes: every content hash both sides have matches (at least one). */
function sameContent(a: { md5Hash: string | null; crc32c: string | null; sizeBytes: number }, b: Record<string, unknown>): boolean {
  if (Number(b.size) !== a.sizeBytes) return false;
  const pairs = [
    [a.md5Hash, b.md5Hash],
    [a.crc32c, b.crc32c],
  ].filter(([x, y]) => x && y);
  return pairs.length > 0 && pairs.every(([x, y]) => x === y);
}

/**
 * Copies exactly the checked generation to releases/{app}/latest.apk
 * (no-cache). Guards, so latest.apk never serves bytes publish didn't
 * check:
 * - the copy names the source generation (GCS refuses a replaced one);
 * - it goes through this call's own staging object, whose content hashes
 *   must match the checked ones before latest.apk is touched (the Storage
 *   emulator ignores generations);
 * - staging → latest.apk is pinned to the staging generation just checked.
 * Any failing: APK_CHANGED (upload again, then publish); latest.apk is
 * left as it was. Only this call's staging object is deleted.
 */
export async function copyToLatest(bucket: Bucket, app: PartnerApp, apk: CheckedApk, input: Pick<PublishInput, "versionCode" | "versionName">) {
  const name = stagingPath(app, randomUUID());
  const staging = bucket.file(name);
  const changed = () => refuse("aborted", "APK_CHANGED", { path: apk.path, checkedGeneration: apk.generation });
  const gone = (e: unknown) => {
    const status = (e as { code?: unknown }).code;
    return status === 404 || status === 412;
  };
  try {
    try {
      await bucket.file(apk.path, { generation: apk.generation }).copy(staging);
    } catch (e) {
      if (gone(e)) changed();
      throw e;
    }
    const [staged] = await staging.getMetadata();
    if (!sameContent(apk, staged as Record<string, unknown>) || staged.generation == null) changed();
    try {
      await bucket.file(name, { generation: String(staged.generation) }).copy(bucket.file(latestPath(app)), {
        cacheControl: "no-cache",
        contentType: "application/vnd.android.package-archive",
        metadata: {
          sha256: apk.sha256,
          certSha256: apk.certSha256,
          versionCode: String(input.versionCode),
          versionName: input.versionName,
          sourceGeneration: apk.generation,
        },
      });
    } catch (e) {
      if (gone(e)) changed();
      throw e;
    }
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    throw new HttpsError("internal", "LATEST_COPY_FAILED", { message: String(e) });
  } finally {
    await staging.delete().catch(() => undefined);
  }
}

/**
 * Best effort, after a publish that moved latest.apk but whose config
 * transaction then refused (e.g. another super_admin published a newer
 * build in between): puts latest.apk back on the build config/appReleases
 * now names. That build's object is releases/{app}/{code}/zyppi-…apk, the
 * same object as its apkUrl; it is copied only if its sha256 still matches
 * the config. With nothing published, latest.apk is removed. Never throws:
 * the caller reports the original refusal.
 */
export async function restoreLatest(bucket: Bucket, app: PartnerApp): Promise<"restored" | "removed" | "skipped"> {
  try {
    const current = parseAppReleases((await db.doc(APP_RELEASES_DOC).get()).data())[app];
    if (!current) {
      await bucket.file(latestPath(app)).delete({ ignoreNotFound: true });
      return "removed";
    }
    const apk = await checkApk(bucket, releasePath(app, current.latestVersionCode, current.latestVersionName));
    if (apk.sha256 !== current.sha256) {
      logger.error("latest.apk not restored: the published object changed", { app, path: apk.path });
      return "skipped";
    }
    await copyToLatest(bucket, app, apk, { versionCode: current.latestVersionCode, versionName: current.latestVersionName });
    return "restored";
  } catch (error) {
    logger.error("latest.apk not restored", { app, error: String(error) });
    return "skipped";
  }
}

/**
 * Validates the build, points releases/{app}/latest.apk at the exact
 * object generation it checked, then writes config/appReleases.{app},
 * mirrors the minimum into config/features (older builds gate on it) and
 * logs it, in one transaction that checks against the published release
 * again. Exported for the emulator tests.
 */
export async function publishRelease(actor: Actor, raw: unknown, deps: PublishDeps = {}): Promise<AppRelease> {
  const input = readPublishInput(raw);
  const bucket = deps.bucketName ? getStorage().bucket(deps.bucketName) : getStorage().bucket();
  const path = releasePath(input.app, input.versionCode, input.versionName);
  const apk = await checkApk(bucket, path);
  if (input.certSha256 !== null && input.certSha256 !== apk.certSha256) {
    refuse("failed-precondition", "CERT_SHA256_MISMATCH", { sent: input.certSha256, uploaded: apk.certSha256 });
  }
  const apkUrl = downloadUrl(bucket.name, path, deps.downloadBase);
  if (!isAllowedReleaseUrl(apkUrl)) refuse("failed-precondition", "BAD_HOST");
  const checks = { ...input, sha256: apk.sha256, certSha256: apk.certSha256 };

  const releasesRef = db.doc(APP_RELEASES_DOC);
  const featuresRef = db.doc(FEATURES_DOC);
  // Refuse before latest.apk moves; the transaction checks again.
  assertAgainstPrevious(parseAppReleases((await releasesRef.get()).data())[input.app], checks);
  await copyToLatest(bucket, input.app, apk, input);
  await deps.afterCopy?.();

  // A refusal here (a newer build published meanwhile) or any other failure
  // puts latest.apk back on the published build (restoreLatest).
  const release = await db.runTransaction(async (tx) => {
    const [releasesSnap, featuresSnap] = await tx.getAll(releasesRef, featuresRef);
    const before = parseAppReleases(releasesSnap.data())[input.app];
    const { certChanged } = assertAgainstPrevious(before, checks);
    const next: AppRelease = {
      latestVersionCode: input.versionCode,
      latestVersionName: input.versionName,
      minSupportedVersionCode: input.minSupportedVersionCode,
      minSupportedVersionName: input.minSupportedVersionName,
      forceUpdate: input.forceUpdate,
      apkUrl,
      sha256: apk.sha256,
      sizeBytes: apk.sizeBytes,
      certSha256: apk.certSha256,
      releaseNotes: input.notes,
      rolloutPercent: input.rolloutPercent,
      publishedAt: null,
      publishedBy: actor.uid,
    };
    tx.set(
      releasesRef,
      { [input.app]: { ...next, publishedAt: FieldValue.serverTimestamp() }, updatedAt: FieldValue.serverTimestamp() },
      { merge: true },
    );
    const minKey = FEATURES_MIN_KEY[input.app];
    tx.set(
      featuresRef,
      { [minKey]: input.minSupportedVersionName, updatedAt: FieldValue.serverTimestamp(), updatedBy: actor.uid },
      { merge: true },
    );
    const { publishedAt: _b, ...beforeLog } = before ?? ({} as Partial<AppRelease>);
    const { publishedAt: _a, ...afterLog } = next;
    writeAudit(
      actor,
      {
        action: "release.publish",
        target: `${APP_RELEASES_DOC}#${input.app}`,
        before: { release: before ? beforeLog : null, [minKey]: featuresSnap.get(minKey) ?? null },
        after: {
          release: afterLog,
          [minKey]: input.minSupportedVersionName,
          objectGeneration: apk.generation,
          // The signing certificate override (allowCertChange), on record.
          ...(certChanged ? { certChange: { from: before!.certSha256, to: apk.certSha256, allowCertChange: true } } : {}),
        },
      },
      tx,
    );
    return next;
  }).catch(async (e: unknown) => {
    await restoreLatest(bucket, input.app);
    throw e;
  });
  clearAppReleasesCache();
  clearFeaturesCache();
  return release;
}

/**
 * Settings → App releases → Publish (super_admin only).
 * Request: {app, versionCode, versionName, minSupportedVersionCode,
 * minSupportedVersionName, forceUpdate, rolloutPercent,
 * notes: {en?, bn?, hi?, pa?}, certSha256?, allowCertChange?}. The file's
 * sha256 and signing certificate come from the object's metadata.
 * Response: the published release.
 */
export const adminPublishRelease = onCall(async (request) => {
  const actor = requireRole(request, []);
  const r = await publishRelease(actor, request.data);
  return { ...r, publishedAt: null };
});

/** What switching enforce on set offline (Amendment (c)). Counts so far if it stopped early. */
export interface SweepResult {
  riders: number;
  sellers: number;
  /** Old seller devices forgotten (audit R-2): they stop getting new-order rings. */
  sellerDevices: number;
  /** Old riders left online: holding an order / return, or a pending offer. */
  skippedActive: number;
  /** Partners whose update failed (the sweep carries on). */
  failed: number;
  /** The page bound was hit: some online partners weren't looked at. */
  truncated: boolean;
}

export const SWEEP_PAGE_SIZE = 200;
/** At most this many pages per app (SWEEP_PAGE_SIZE each). */
export const SWEEP_MAX_PAGES = 25;
/** Partners handled at once within a page. */
export const SWEEP_PARALLEL = 10;
/**
 * Other instances keep the old config for up to a minute (60 s cache), so
 * an old build can still go online there: the admin page offers to switch
 * on again after this long, which sweeps again. Nothing is scheduled.
 */
export const SWEEP_RERUN_AFTER_MS = 60_000;

const isCurrent = (v: unknown, min: number) => typeof v === "number" && Number.isInteger(v) && v >= min;

type Doc = FirebaseFirestore.QueryDocumentSnapshot;

/** Test seams for the sweep. */
export interface SweepDeps {
  /** Runs after each page is read, before it's processed (race tests). */
  afterPageRead?: (docs: Doc[]) => Promise<unknown>;
}

/** Runs `each` over `items`, at most `limit` at a time. */
async function pool<T>(items: T[], limit: number, each: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await each(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Pages through an equality query in document-id order, bounded. Returns true when truncated. */
async function forEachPage(query: FirebaseFirestore.Query, deps: SweepDeps, each: (doc: Doc) => Promise<void>): Promise<boolean> {
  let last: Doc | null = null;
  for (let page = 0; page < SWEEP_MAX_PAGES; page++) {
    let q = query.orderBy(FieldPath.documentId()).limit(SWEEP_PAGE_SIZE);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    await deps.afterPageRead?.(snap.docs);
    await pool(snap.docs, SWEEP_PARALLEL, each);
    if (snap.size < SWEEP_PAGE_SIZE) return false;
    last = snap.docs[snap.docs.length - 1];
  }
  return true;
}

export const emptySweep = (): SweepResult => ({ riders: 0, sellers: 0, sellerDevices: 0, skippedActive: 0, failed: 0, truncated: false });

/**
 * Sets offline every online partner of `app` whose recorded build is
 * missing or below `min`, using the apps' own offline paths:
 * - riders (`presence.online == true`, the field dispatch filters on) by
 *   rider doc `appVersionCode` (riderRegisterDevice), through
 *   takeRiderOfflineIfIdle (reason "upgrade_required"): it re-reads the
 *   rider in a transaction and leaves alone anyone who meanwhile holds an
 *   order, return or offer (skippedActive);
 * - sellers (`isOnline == true`) by the highest `appVersionCode` among the
 *   shop's devices (sellerRegisterDevice), through setShopOnline. Shops
 *   with open orders are swept too: accept, reject and packing stay
 *   exempt from the gate, and offline only stops new orders. Each old
 *   device (missing or low `appVersionCode`) is also forgotten, so an old
 *   staff phone in a shop whose owner has updated stops ringing (audit
 *   R-2); it can't register again until it updates (sellerRegisterDevice
 *   is gated).
 * One partner failing is counted (failed) and the rest carry on. Counts
 * go into `result` as they happen, so a caller sees them even if a page
 * read throws. Reads only online partners (plus devices of online
 * shops), at most SWEEP_MAX_PAGES × SWEEP_PAGE_SIZE per app,
 * SWEEP_PARALLEL at a time.
 */
export async function sweepOldPartners(
  app: PartnerApp,
  min: number,
  actor: Actor,
  result: SweepResult = emptySweep(),
  deps: SweepDeps = {},
): Promise<SweepResult> {
  const guarded = (what: (doc: Doc) => Promise<void>) => async (doc: Doc) => {
    try {
      await what(doc);
    } catch (error) {
      result.failed++;
      logger.warn("Upgrade sweep: partner not updated", { app, id: doc.id, error: String(error) });
    }
  };
  if (app === "rider") {
    result.truncated = await forEachPage(
      db.collection(RIDERS).where("presence.online", "==", true),
      deps,
      guarded(async (r) => {
        if (isCurrent(r.get("appVersionCode"), min)) return;
        const outcome = await takeRiderOfflineIfIdle(r.ref, "upgrade_required");
        if (outcome === "offline") result.riders++;
        else if (outcome === "active" || outcome === "offer") result.skippedActive++;
      }),
    );
  } else {
    result.truncated = await forEachPage(
      db.collection(SELLERS).where("isOnline", "==", true),
      deps,
      guarded(async (s) => {
        const devices = await s.ref.collection("devices").select("appVersionCode").get();
        const old = devices.docs.filter((d) => !isCurrent(d.get("appVersionCode"), min));
        await Promise.all(old.map((d) => d.ref.delete()));
        result.sellerDevices += old.length;
        if (old.length < devices.size) return;
        await setShopOnline(s.ref, false, actor.uid);
        result.sellers++;
      }),
    );
  }
  return result;
}

/**
 * Turns the server-side minimum-version check on or off for one app
 * (shared/app_version.ts requireMinVersion). Turning it on needs a
 * published release (NO_RELEASE) and then sets offline the online
 * partners on old builds (sweepOldPartners), returning `rerunAfterMs`
 * (switch on again then to sweep what other instances let through);
 * switching off sweeps nothing. The audit row (written after the sweep,
 * also if it stops early, with the counts so far) records `swept`.
 * Exported for the emulator tests.
 */
export async function setServerEnforce(
  actor: Actor,
  raw: unknown,
  deps: SweepDeps = {},
): Promise<{ app: PartnerApp; on: boolean; swept: SweepResult | null; rerunAfterMs?: number }> {
  const d = (raw ?? {}) as Record<string, unknown>;
  if (!isPartnerApp(d.app)) refuse("invalid-argument", "BAD_APP");
  if (typeof d.on !== "boolean") refuse("invalid-argument", "BAD_ON");
  const app = d.app;
  const on = d.on;
  const ref = db.doc(APP_RELEASES_DOC);
  const { before, min } = await db.runTransaction(async (tx) => {
    const current = parseAppReleases((await tx.get(ref)).data());
    if (on && !current[app]) refuse("failed-precondition", "NO_RELEASE");
    tx.set(ref, { serverEnforce: { [app]: on }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { before: current.serverEnforce[app], min: current[app]?.minSupportedVersionCode ?? null };
  });
  clearAppReleasesCache();
  // After the switch commits, so a swept partner can't go online again
  // on this instance (others pick it up within the 60 s cache).
  const swept = on && min !== null ? emptySweep() : null;
  let sweepError: string | null = null;
  try {
    if (swept) await sweepOldPartners(app, min!, actor, swept, deps);
  } catch (e) {
    sweepError = String(e);
    throw new HttpsError("internal", "SWEEP_FAILED", { message: sweepError, swept });
  } finally {
    await writeAudit(actor, {
      action: "release.serverEnforce",
      target: `${APP_RELEASES_DOC}#${app}`,
      before: { on: before },
      after: { on, minSupportedVersionCode: min, swept: swept ? { ...swept } : null, ...(sweepError ? { sweepError } : {}) },
    });
  }
  return { app, on, swept, ...(on ? { rerunAfterMs: SWEEP_RERUN_AFTER_MS } : {}) };
}

/**
 * Request: {app: "seller" | "rider", on: boolean}. super_admin only.
 * Response: {app, on, swept: {riders, sellers, skippedActive, failed, truncated} | null,
 * rerunAfterMs? (on only: offer "switch on again" after this long)}.
 */
export const adminSetServerEnforce = onCall({ timeoutSeconds: 300 }, async (request) =>
  setServerEnforce(requireRole(request, []), request.data),
);
