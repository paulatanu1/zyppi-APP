import { afterEach, describe, expect, it } from "vitest";
import { gateReaders, parseAppReleases, requireCurrentBuild } from "../../src/shared/app_version";
import { LIMITS, RateLimiter, rateLimit } from "../../src/shared/rate_limit";

const realReaders = { ...gateReaders };
afterEach(() => Object.assign(gateReaders, realReaders));

const releases = (enforce: boolean) =>
  parseAppReleases({
    seller: { latestVersionCode: 20, minSupportedVersionCode: 15 },
    serverEnforce: { seller: enforce },
  });

describe("requireCurrentBuild (audit R-2: sellerRegisterDevice)", () => {
  it("refuses a build below the minimum with UPGRADE_REQUIRED when enforce is on", async () => {
    gateReaders.releases = async () => releases(true);
    await expect(requireCurrentBuild({ data: { _vc: 14 } }, "seller")).rejects.toThrow("UPGRADE_REQUIRED");
    await expect(requireCurrentBuild({ data: {} }, "seller")).rejects.toThrow("UPGRADE_REQUIRED");
  });

  it("lets a current build through, and anything through with enforce off", async () => {
    gateReaders.releases = async () => releases(true);
    await expect(requireCurrentBuild({ data: { _vc: 15 } }, "seller")).resolves.toBeUndefined();
    gateReaders.releases = async () => releases(false);
    await expect(requireCurrentBuild({ data: { _vc: 1 } }, "seller")).resolves.toBeUndefined();
  });

  it("ignores partner maintenance (phones must still register during it)", async () => {
    gateReaders.releases = async () => releases(true);
    gateReaders.features = async () => {
      throw new Error("features must not be read");
    };
    await expect(requireCurrentBuild({ data: { _vc: 20 } }, "seller")).resolves.toBeUndefined();
  });

  it("fails open when the release config can't be read", async () => {
    gateReaders.releases = async () => {
      throw new Error("firestore down");
    };
    await expect(requireCurrentBuild({ data: { _vc: 1 } }, "seller")).resolves.toBeUndefined();
  });
});

describe("seller callable limits (audit R-1)", () => {
  it("covers every seller callable that changes data", () => {
    expect(LIMITS).toMatchObject({
      sellerSaveListing: 60,
      sellerAdjustStock: 60,
      sellerAcceptOrder: 30,
      sellerMarkReady: 30,
      storeConfirmPickup: 20,
      sellerRejectOrder: 10,
      sellerItemsMissing: 10,
      sellerSubmitProduct: 10,
      sellerRegisterDevice: 20,
      sellerSetOnline: 10,
      sellerRemoveStaff: 10,
      sellerAddStaff: 5,
      sellerRequestPayout: 3,
    });
  });

  it("refuses the 4th payout request in a minute, per login", () => {
    const l = new RateLimiter();
    for (let i = 0; i < 3; i++) rateLimit("sellerRequestPayout", "owner-1", 10 + i, l);
    expect(() => rateLimit("sellerRequestPayout", "owner-1", 20, l)).toThrow("RATE_LIMITED");
    expect(() => rateLimit("sellerRequestPayout", "owner-2", 20, l)).not.toThrow();
  });
});
