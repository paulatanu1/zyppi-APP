import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import {
  NO_REFERENCE_PASSES_PER_WEEK,
  SELFIE_FAILS_PER_DAY,
  SELFIE_MAX_AGE_MS,
  SELFIE_MIN_SCORE,
  SCORE_EPSILON,
  judgeSelfie,
  noRefPassUpdate,
  noRefPassesIn,
  readSelfie,
  reviewClearedAt,
} from "../../src/dispatch/selfie";

const now = Date.UTC(2026, 10, 24, 6);
const ok = { path: "riders/u1/duty/1764000000000.jpg", score: 0.9, noReference: false };

describe("readSelfie", () => {
  it("takes the rider's own duty selfie", () => {
    expect(readSelfie("u1", ok)).toEqual(ok);
    expect(readSelfie("u1", { path: ok.path, noReference: true })).toEqual({
      path: ok.path,
      score: null,
      noReference: true,
    });
  });

  it("refuses missing, foreign or odd paths and missing scores", () => {
    expect(readSelfie("u1", undefined)).toBeNull();
    expect(readSelfie("u1", { ...ok, path: "riders/u2/duty/1.jpg" })).toBeNull();
    expect(readSelfie("u1", { ...ok, path: "riders/u1/kyc/selfie.jpg" })).toBeNull();
    expect(readSelfie("u1", { ...ok, path: "riders/u1/duty/../kyc/a.jpg" })).toBeNull();
    expect(readSelfie("u1", { path: ok.path, score: "0.9" })).toBeNull();
    expect(readSelfie("u1", { path: ok.path, score: Number.NaN })).toBeNull();
  });

  it("refuses a score outside [-1, 1], even with noReference", () => {
    expect(readSelfie("u1", { ...ok, score: 5 })).toBeNull();
    expect(readSelfie("u1", { ...ok, score: -1.01 })).toBeNull();
    expect(readSelfie("u1", { ...ok, score: Number.POSITIVE_INFINITY })).toBeNull();
    expect(readSelfie("u1", { path: ok.path, score: Number.NaN, noReference: true })).toBeNull();
    expect(readSelfie("u1", { path: ok.path, score: null, noReference: true })).not.toBeNull();
    expect(readSelfie("u1", { ...ok, score: 1 })).toEqual({ ...ok, score: 1 });
    expect(readSelfie("u1", { ...ok, score: -1 })).toEqual({ ...ok, score: -1 });
  });
});

describe("judgeSelfie", () => {
  const fresh = { uploadedMs: now - 30_000, nowMs: now, failsToday: 0 };

  it("passes a fresh selfie at or above the score", () => {
    expect(judgeSelfie(ok, fresh)).toBe("ok");
    expect(judgeSelfie({ ...ok, score: SELFIE_MIN_SCORE }, fresh)).toBe("ok");
  });

  it("refuses a low score", () => {
    expect(judgeSelfie({ ...ok, score: SELFIE_MIN_SCORE - 0.01 }, fresh)).toBe("SELFIE_MISMATCH");
  });

  it("lets liveness-only (no reference) through", () => {
    expect(judgeSelfie({ ...ok, score: null, noReference: true }, fresh)).toBe("ok");
  });

  it("needs a selfie uploaded in the last few minutes", () => {
    expect(judgeSelfie(null, fresh)).toBe("SELFIE_REQUIRED");
    expect(judgeSelfie(ok, { ...fresh, uploadedMs: null })).toBe("SELFIE_REQUIRED");
    expect(judgeSelfie(ok, { ...fresh, uploadedMs: now - SELFIE_MAX_AGE_MS - 1 })).toBe("SELFIE_REQUIRED");
  });

  it("refuses a score that isn't a cosine score as SELFIE_REQUIRED", () => {
    expect(judgeSelfie({ ...ok, score: 5 }, fresh)).toBe("SELFIE_REQUIRED");
    expect(judgeSelfie({ ...ok, score: Number.NaN }, fresh)).toBe("SELFIE_REQUIRED");
    expect(judgeSelfie({ ...ok, score: -2 }, fresh)).toBe("SELFIE_REQUIRED");
    expect(judgeSelfie({ ...ok, score: 5, noReference: true }, fresh)).toBe("SELFIE_REQUIRED");
  });

  it("caps liveness-only passes per week until ops clear the rider", () => {
    const noRef = { ...ok, score: null, noReference: true };
    expect(judgeSelfie(noRef, { ...fresh, noRefPassesThisWeek: NO_REFERENCE_PASSES_PER_WEEK - 1 })).toBe("ok");
    expect(judgeSelfie(noRef, { ...fresh, noRefPassesThisWeek: NO_REFERENCE_PASSES_PER_WEEK })).toBe(
      "SELFIE_REVIEW_NEEDED",
    );
    expect(
      judgeSelfie(noRef, { ...fresh, noRefPassesThisWeek: NO_REFERENCE_PASSES_PER_WEEK, reviewCleared: true }),
    ).toBe("ok");
    // A matched selfie isn't capped.
    expect(judgeSelfie(ok, { ...fresh, noRefPassesThisWeek: 99 })).toBe("ok");
  });

  it("locks after too many failures in a day", () => {
    expect(judgeSelfie(ok, { ...fresh, failsToday: SELFIE_FAILS_PER_DAY })).toBe("SELFIE_LOCKED");
    expect(judgeSelfie(ok, { ...fresh, failsToday: SELFIE_FAILS_PER_DAY - 1 })).toBe("ok");
  });
});

describe("noReference counters", () => {
  it("counts this IST week's passes only", () => {
    expect(noRefPassesIn({ week: "2026-11-23", count: 2 }, "2026-11-23")).toBe(2);
    expect(noRefPassesIn({ week: "2026-11-16", count: 2 }, "2026-11-23")).toBe(0);
    expect(noRefPassesIn(undefined, "2026-11-23")).toBe(0);
  });

  it("a clearance lasts until clearedUntil", () => {
    expect(reviewClearedAt({ clearedUntil: Timestamp.fromMillis(now + 1) }, now)).toBe(true);
    expect(reviewClearedAt({ clearedUntil: Timestamp.fromMillis(now) }, now)).toBe(false);
    expect(reviewClearedAt(undefined, now)).toBe(false);
  });
});

describe("score float tolerance (QA B8)", () => {
  it("accepts a cosine that rounded just past ±1, not more", () => {
    expect(readSelfie("u1", { ...ok, score: 1 + 1e-7 })).not.toBeNull();
    expect(readSelfie("u1", { ...ok, score: -1 - 1e-7 })).not.toBeNull();
    expect(readSelfie("u1", { ...ok, score: 1 + 2 * SCORE_EPSILON })).toBeNull();
    const fresh = { uploadedMs: now - 30_000, nowMs: now, failsToday: 0 };
    expect(judgeSelfie({ ...ok, score: 1.0000004 }, fresh)).toBe("ok");
    expect(judgeSelfie({ ...ok, score: 1.001 }, fresh)).toBe("SELFIE_REQUIRED");
  });
});

describe("noRefPassUpdate (atomic weekly count)", () => {
  it("increments within the stored week, restarts at 1 in a new one", () => {
    expect(noRefPassUpdate({ week: "2026-11-23", count: 1 }, "2026-11-23")).toEqual({
      "selfieNoRefWeek.count": FieldValue.increment(1),
    });
    expect(noRefPassUpdate({ week: "2026-11-16", count: 2 }, "2026-11-23")).toEqual({
      selfieNoRefWeek: { week: "2026-11-23", count: 1 },
    });
    expect(noRefPassUpdate(undefined, "2026-11-23")).toEqual({ selfieNoRefWeek: { week: "2026-11-23", count: 1 } });
  });
});
