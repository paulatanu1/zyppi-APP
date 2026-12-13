import { describe, expect, it } from "vitest";
import { assertAgainstPrevious, customMetadataValue, downloadUrl, normalizeSha256, readPublishInput, releasePath } from "../../src/admin/releases";
import { compareVersionNames, isAllowedReleaseUrl, parseAppReleases, versionCodeOf } from "../../src/shared/app_version";
import { parseFeatures } from "../../src/shared/features";

describe("isAllowedReleaseUrl", () => {
  it("takes https on the three hosts (and zyppi.in subdomains) only", () => {
    expect(isAllowedReleaseUrl("https://zyppi.in/download/seller")).toBe(true);
    expect(isAllowedReleaseUrl("https://www.zyppi.in/a.apk")).toBe(true);
    expect(isAllowedReleaseUrl("https://firebasestorage.googleapis.com/v0/b/x/o/a?alt=media")).toBe(true);
    expect(isAllowedReleaseUrl("https://storage.googleapis.com/x/a.apk")).toBe(true);
    expect(isAllowedReleaseUrl("http://zyppi.in/a.apk")).toBe(false);
    expect(isAllowedReleaseUrl("https://zyppi.in.evil.com/a.apk")).toBe(false);
    expect(isAllowedReleaseUrl("https://evilzyppi.in/a.apk")).toBe(false);
    expect(isAllowedReleaseUrl("https://user@zyppi.in/a.apk")).toBe(false);
    expect(isAllowedReleaseUrl("https://zyppi.in:8443/a.apk")).toBe(false);
    expect(isAllowedReleaseUrl("not a url")).toBe(false);
    expect(isAllowedReleaseUrl(42)).toBe(false);
  });

  it("accepts the URL publish builds", () => {
    const url = downloadUrl("zippy.appspot.com", releasePath("rider", 7, "1.0.1"));
    expect(url).toBe("https://firebasestorage.googleapis.com/v0/b/zippy.appspot.com/o/releases%2Frider%2F7%2Fzyppi-rider-1.0.1.apk?alt=media");
    expect(isAllowedReleaseUrl(url)).toBe(true);
  });
});

describe("parseAppReleases", () => {
  it("treats a missing doc as nothing published and enforce off", () => {
    expect(parseAppReleases(undefined)).toEqual({ seller: null, rider: null, serverEnforce: { seller: false, rider: false } });
  });

  it("drops a malformed app and only takes enforce === true", () => {
    const r = parseAppReleases({
      seller: { latestVersionCode: "12", minSupportedVersionCode: 1 },
      rider: { latestVersionCode: 12, minSupportedVersionCode: 3, rolloutPercent: 140, releaseNotes: { en: "x", bn: 5 } },
      serverEnforce: { seller: "true", rider: true },
    });
    expect(r.seller).toBeNull();
    expect(r.rider).toMatchObject({ latestVersionCode: 12, minSupportedVersionCode: 3, rolloutPercent: 100, forceUpdate: false });
    expect(r.rider!.releaseNotes).toEqual({ en: "x", bn: "", hi: "", pa: "" });
    expect(r.serverEnforce).toEqual({ seller: false, rider: true });
  });
});

describe("versionCodeOf", () => {
  it("takes a positive integer _vc only", () => {
    expect(versionCodeOf({ _vc: 12 })).toBe(12);
    expect(versionCodeOf({ _vc: 0 })).toBeNull();
    expect(versionCodeOf({ _vc: 1.5 })).toBeNull();
    expect(versionCodeOf({ _vc: "12" })).toBeNull();
    expect(versionCodeOf({})).toBeNull();
    expect(versionCodeOf(null)).toBeNull();
  });
});

describe("readPublishInput", () => {
  const ok = {
    app: "seller",
    versionCode: 5,
    versionName: "1.0.0",
    minSupportedVersionCode: 5,
    minSupportedVersionName: "1.0.0",
    forceUpdate: true,
    rolloutPercent: 0,
    certSha256: "AA:".repeat(31) + "AA",
  };

  it("normalises the certificate and fills missing notes", () => {
    const r = readPublishInput({ ...ok, notes: { hi: "  नया  " } });
    expect(r.certSha256).toBe("aa".repeat(32));
    expect(r.notes).toEqual({ en: "", bn: "", hi: "नया", pa: "" });
    expect(r.rolloutPercent).toBe(0);
  });

  it("makes certSha256 optional and refuses a min name above the build (numeric)", () => {
    const { certSha256: _c, ...noCert } = ok;
    expect(readPublishInput(noCert).certSha256).toBeNull();
    expect(() => readPublishInput({ ...ok, versionName: "1.9.0", minSupportedVersionName: "1.10.0" })).toThrow("MIN_NAME_ABOVE_LATEST");
    expect(() => readPublishInput({ ...ok, versionName: "1.10.0", minSupportedVersionName: "1.9.0" })).not.toThrow();
  });

  it("refuses an over-long note", () => {
    expect(() => readPublishInput({ ...ok, notes: { en: "x".repeat(1001) } })).toThrow("BAD_NOTES");
  });
});

describe("assertAgainstPrevious", () => {
  const current = parseAppReleases({
    rider: {
      latestVersionCode: 10,
      latestVersionName: "1.9.0",
      minSupportedVersionCode: 5,
      minSupportedVersionName: "1.5.0",
      sha256: "a".repeat(64),
      certSha256: "c".repeat(64),
    },
  }).rider;
  const next = (over: Record<string, unknown> = {}) => ({
    versionCode: 11,
    versionName: "1.10.0",
    minSupportedVersionCode: 5,
    minSupportedVersionName: "1.5.0",
    allowCertChange: false,
    sha256: "b".repeat(64),
    certSha256: "c".repeat(64),
    ...over,
  });

  it("allows higher codes, 1.10.0 after 1.9.0, and the identical file again", () => {
    expect(assertAgainstPrevious(null, next({ versionCode: 1 }))).toEqual({ certChanged: false });
    expect(assertAgainstPrevious(current, next())).toEqual({ certChanged: false });
    expect(() => assertAgainstPrevious(current, next({ versionCode: 10, versionName: "1.9.0", sha256: "a".repeat(64) }))).not.toThrow();
  });

  it("refuses each problem with its own code", () => {
    expect(() => assertAgainstPrevious(current, next({ versionCode: 9 }))).toThrow("VERSION_NOT_NEWER");
    expect(() => assertAgainstPrevious(current, next({ versionCode: 10 }))).toThrow("SAME_VERSION_DIFFERENT_FILE");
    expect(() => assertAgainstPrevious(current, next({ versionName: "1.8.9" }))).toThrow("VERSION_NAME_DOWN");
    expect(() => assertAgainstPrevious(current, next({ minSupportedVersionCode: 6, minSupportedVersionName: "1.4.0" }))).toThrow(
      "MIN_NAME_CONTRADICTS_CODE",
    );
    expect(() => assertAgainstPrevious(current, next({ certSha256: "d".repeat(64) }))).toThrow("CERT_CHANGED");
    expect(assertAgainstPrevious(current, next({ certSha256: "d".repeat(64), allowCertChange: true }))).toEqual({ certChanged: true });
  });
});

describe("compareVersionNames", () => {
  it("compares numerically", () => {
    expect(compareVersionNames("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareVersionNames("1.9.9", "1.10.0")).toBeLessThan(0);
    expect(compareVersionNames("2.0.0", "2.0.0")).toBe(0);
  });
});

describe("normalizeSha256", () => {
  it("takes plain or colon-separated hex in any case", () => {
    expect(normalizeSha256("AB:".repeat(31) + "AB")).toBe("ab".repeat(32));
    expect(normalizeSha256("A".repeat(64))).toBe("a".repeat(64));
    expect(normalizeSha256("xyz")).toBe("");
    expect(normalizeSha256(undefined)).toBe("");
  });
});

describe("customMetadataValue", () => {
  it("finds sha256 / certSha256 whatever case the upload tool kept", () => {
    expect(customMetadataValue({ sha256: "a", certSha256: "b" }, "certSha256")).toBe("b");
    expect(customMetadataValue({ sha256: "a", certsha256: "b" }, "certSha256")).toBe("b");
    expect(customMetadataValue({ SHA256: "a", CERTSHA256: "b" }, "sha256")).toBe("a");
    expect(customMetadataValue({ SHA256: "a", CERTSHA256: "b" }, "certSha256")).toBe("b");
  });

  it("prefers the exact key, and is undefined when missing", () => {
    expect(customMetadataValue({ certsha256: "lower", certSha256: "exact" }, "certSha256")).toBe("exact");
    expect(customMetadataValue({ sha256: "a" }, "certSha256")).toBeUndefined();
    expect(customMetadataValue(undefined, "sha256")).toBeUndefined();
    expect(customMetadataValue(null, "sha256")).toBeUndefined();
    expect(customMetadataValue("x", "sha256")).toBeUndefined();
  });
});

describe("features maintenance.partners", () => {
  it("defaults off and reads only a boolean", () => {
    expect(parseFeatures(undefined).maintenance.partners).toBe(false);
    expect(parseFeatures({ maintenance: { partners: "yes" } }).maintenance.partners).toBe(false);
    expect(parseFeatures({ maintenance: { partners: true } }).maintenance.partners).toBe(true);
  });
});
