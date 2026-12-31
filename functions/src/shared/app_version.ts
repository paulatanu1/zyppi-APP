import { logger } from "firebase-functions";
import { type CallableRequest, HttpsError } from "firebase-functions/https";
import { type Features, getFeatures } from "./features";
import { db } from "./firebase";

/**
 * Website-distributed seller and rider APKs (Batch 6S).
 *
 * `config/appReleases` (public read, written only by adminPublishRelease /
 * adminSetServerEnforce in admin/releases.ts) says which build is current
 * per app and the oldest one still allowed. The apps gate on it; the
 * server gate below is the backstop for old builds that ignore it.
 */
export const APP_RELEASES_DOC = "config/appReleases";

export const PARTNER_APPS = ["seller", "rider"] as const;
export type PartnerApp = (typeof PARTNER_APPS)[number];

export const isPartnerApp = (v: unknown): v is PartnerApp =>
  typeof v === "string" && (PARTNER_APPS as readonly string[]).includes(v);

export const RELEASE_NOTE_LANGS = ["en", "bn", "hi", "pa"] as const;
export type ReleaseNotes = Record<(typeof RELEASE_NOTE_LANGS)[number], string>;

/** One app's published build. */
export interface AppRelease {
  latestVersionCode: number;
  latestVersionName: string;
  minSupportedVersionCode: number;
  minSupportedVersionName: string;
  /** true: block every build below latest, not only below min. */
  forceUpdate: boolean;
  /** Immutable versioned object (public download URL). */
  apkUrl: string;
  /** SHA-256 of the APK file (hex, lowercase). */
  sha256: string;
  sizeBytes: number;
  /** SHA-256 of the signing certificate (hex, lowercase). */
  certSha256: string;
  releaseNotes: ReleaseNotes;
  /** Soft prompt only (uid-hash bucket in the app), 0–100. */
  rolloutPercent: number;
  /** Firestore Timestamp (kept as is). */
  publishedAt: unknown;
  publishedBy: string | null;
}

export interface AppReleases {
  seller: AppRelease | null;
  rider: AppRelease | null;
  /** Server-side minimum-version switch per app (off by default). */
  serverEnforce: Record<PartnerApp, boolean>;
}

/** x.y.z, like config/features' min*AppVersion. */
export const VERSION_NAME = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
/** x.y.z compared numerically (1.10.0 > 1.9.0): negative, 0 or positive. */
export function compareVersionNames(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Android's versionCode ceiling. */
export const MAX_VERSION_CODE = 2_100_000_000;
export const HEX_SHA256 = /^[0-9a-f]{64}$/;

const isCode = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_VERSION_CODE;
const str = (v: unknown) => (typeof v === "string" ? v : "");

function parseRelease(raw: unknown): AppRelease | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isCode(r.latestVersionCode) || !isCode(r.minSupportedVersionCode)) return null;
  const notes = (r.releaseNotes ?? {}) as Record<string, unknown>;
  const rollout = typeof r.rolloutPercent === "number" ? Math.round(r.rolloutPercent) : 100;
  return {
    latestVersionCode: r.latestVersionCode,
    latestVersionName: str(r.latestVersionName),
    minSupportedVersionCode: r.minSupportedVersionCode,
    minSupportedVersionName: str(r.minSupportedVersionName),
    forceUpdate: r.forceUpdate === true,
    apkUrl: str(r.apkUrl),
    sha256: str(r.sha256),
    sizeBytes: typeof r.sizeBytes === "number" && r.sizeBytes >= 0 ? r.sizeBytes : 0,
    certSha256: str(r.certSha256),
    releaseNotes: Object.fromEntries(RELEASE_NOTE_LANGS.map((l) => [l, str(notes[l])])) as ReleaseNotes,
    rolloutPercent: Math.min(100, Math.max(0, rollout)),
    publishedAt: r.publishedAt ?? null,
    publishedBy: typeof r.publishedBy === "string" ? r.publishedBy : null,
  };
}

/** Tolerant read: a missing or malformed app is null; enforce defaults off. */
export function parseAppReleases(raw: Record<string, unknown> | undefined): AppReleases {
  const enforce = (raw?.serverEnforce ?? {}) as Record<string, unknown>;
  return {
    seller: parseRelease(raw?.seller),
    rider: parseRelease(raw?.rider),
    serverEnforce: { seller: enforce.seller === true, rider: enforce.rider === true },
  };
}

// Read on every partner callable: cached a minute per instance, like
// getFeatures, so the gate costs ~no reads on a warm instance.
const TTL_MS = 60_000;
let cache: { at: number; value: AppReleases } | null = null;

export async function getAppReleases(nowMs = Date.now()): Promise<AppReleases> {
  if (cache && nowMs - cache.at < TTL_MS) return cache.value;
  const snap = await db.doc(APP_RELEASES_DOC).get();
  cache = { at: nowMs, value: parseAppReleases(snap.data()) };
  return cache.value;
}

/** After a write on this instance, and between emulator tests. */
export function clearAppReleasesCache(): void {
  cache = null;
}

/** Hosts an apkUrl may point at (also checked by the apps). */
export const RELEASE_URL_HOSTS = ["zyppi.in", "firebasestorage.googleapis.com", "storage.googleapis.com"] as const;

/** An https URL on an allowed host (zyppi.in subdomains count). */
export function isAllowedReleaseUrl(url: unknown): url is string {
  if (typeof url !== "string" || url.length > 2048) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
    const h = u.hostname.toLowerCase();
    return RELEASE_URL_HOSTS.some((allowed) => h === allowed || (allowed === "zyppi.in" && h.endsWith(".zyppi.in")));
  } catch {
    return false;
  }
}

/** Fields the partner apps' callable wrapper adds to every payload. */
export const VERSION_CODE_FIELD = "_vc";
export const APP_FIELD = "_app";

/** The caller's build (`_vc`), or null when missing or not a valid code. */
export function versionCodeOf(data: unknown): number | null {
  const v = (data as Record<string, unknown> | null | undefined)?.[VERSION_CODE_FIELD];
  return isCode(v) ? v : null;
}

export const UPGRADE_REQUIRED = "UPGRADE_REQUIRED";
export const MAINTENANCE = "MAINTENANCE";

/**
 * Refuses an old build with `failed-precondition` UPGRADE_REQUIRED, only
 * while `serverEnforce[app]` is on and a release is published. A missing
 * `_vc` counts as too old (builds before the wrapper don't send it).
 */
export async function requireMinVersion(request: Pick<CallableRequest, "data">, app: PartnerApp): Promise<void> {
  assertMinVersion(await gateReaders.releases(), request, app);
}

/** requireMinVersion on an already-read config. */
export function assertMinVersion(releases: AppReleases, request: Pick<CallableRequest, "data">, app: PartnerApp): void {
  const release = releases[app];
  if (!releases.serverEnforce[app] || !release) return;
  const vc = versionCodeOf(request.data);
  if (vc !== null && vc >= release.minSupportedVersionCode) return;
  throw new HttpsError("failed-precondition", UPGRADE_REQUIRED, {
    minSupportedVersionCode: release.minSupportedVersionCode,
    latestVersionName: release.latestVersionName,
    apkUrl: release.apkUrl,
  });
}

/** Where the gate reads its config; swappable in tests (fail-open). */
export const gateReaders = {
  releases: (): Promise<AppReleases> => getAppReleases(),
  features: (): Promise<Features> => getFeatures(),
};

/** Share of gate read failures logged (each call would otherwise log). */
export const GATE_FAILURE_LOG_SAMPLE = 0.1;
export const gateLogSampler = { pick: (): boolean => Math.random() < GATE_FAILURE_LOG_SAMPLE };

/** True when the read failed: the gate then lets the call through. */
async function failedOpen<T>(what: string, read: () => Promise<T>): Promise<{ value: T } | null> {
  try {
    return { value: await read() };
  } catch (error) {
    if (gateLogSampler.pick()) {
      logger.warn("Partner gate read failed; allowing the call", { what, error: String(error), sampleRate: GATE_FAILURE_LOG_SAMPLE });
    }
    return null;
  }
}

/**
 * How a partner callable is gated: "block only going online" (amendment
 * (b)). New work reaches a partner only while online, so going online is
 * the gate. `finishesJob`: everything else that handles work already
 * routed to the partner (offers, accepted orders, held deliveries and
 * returns), registers the device, or stops work (offline, break, cancel a
 * slot, remove a login). Such calls pass maintenance and the minimum
 * version, so nobody is stranded mid-delivery (§2.5).
 */
export interface PartnerGate {
  finishesJob?: boolean;
}

/**
 * Partner maintenance (`config/features.maintenance.partners`, refused
 * with `unavailable` MAINTENANCE), then the minimum version. Run by
 * requireSeller / requireRider.
 */
export async function requirePartnerAccess(
  request: Pick<CallableRequest, "data">,
  app: PartnerApp,
  gate: PartnerGate = {},
): Promise<void> {
  if (gate.finishesJob === true) return;
  // Fail open: the apps' own gates come first; this is only the backstop,
  // and a config read error must never stop partners working.
  const features = await failedOpen("features", gateReaders.features);
  if (features?.value.maintenance.partners) {
    const message = features.value.maintenance.message || null;
    throw new HttpsError("unavailable", MAINTENANCE, { message });
  }
  const releases = await failedOpen("appReleases", gateReaders.releases);
  if (releases) assertMinVersion(releases.value, request, app);
}

/** For callables that finish held work (see PartnerGate). */
export const FINISHES_JOB: PartnerGate = Object.freeze({ finishesJob: true });

/**
 * The version half of the gate only, failing open like
 * requirePartnerAccess: for calls that must keep working during partner
 * maintenance but not on builds below the minimum (sellerRegisterDevice,
 * audit R-2: an outdated phone can't sign up for new-order rings).
 */
export async function requireCurrentBuild(request: Pick<CallableRequest, "data">, app: PartnerApp): Promise<void> {
  const releases = await failedOpen("appReleases", gateReaders.releases);
  if (releases) assertMinVersion(releases.value, request, app);
}
