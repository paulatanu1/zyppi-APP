import { Timestamp } from "firebase-admin/firestore";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { adminPublishRelease, adminSetServerEnforce, setServerEnforce } from "../../src/admin/releases";
import { updateFeatures } from "../../src/admin/features";
import { adjustStock } from "../../src/catalog/inventory";
import { riderArrived } from "../../src/dispatch/delivery";
import { riderCancelSlot } from "../../src/dispatch/gigs";
import { riderBreak, riderPing, riderRegisterDevice, riderRespondOffer, riderSetOnline } from "../../src/dispatch/presence";
import { adminSaveListingFor } from "../../src/marketplace/listings";
import {
  sellerAcceptOrder,
  sellerMarkReady,
  sellerRegisterDevice,
  sellerRejectOrder,
  sellerReportIssue,
} from "../../src/marketplace/seller_orders";
import { sellerRemoveStaff, sellerSetOnline } from "../../src/marketplace/sellers";
import { riderRespondReturnOffer } from "../../src/returns/rider";
import { APP_RELEASES_DOC, clearAppReleasesCache, gateReaders, getAppReleases } from "../../src/shared/app_version";
import { clearFeaturesCache, getFeatures } from "../../src/shared/features";
import { db } from "../../src/shared/firebase";
import type { Actor } from "../../src/shared/roles";
import { AREA, resetData } from "./fixtures";

// Batch 6S Phase B: server-side minimum version (S1–S3), partner
// maintenance (R4), version census on device registration, seller inbox
// rows for staff listing / stock edits, and the publish refusals that
// don't need Storage (S4, part; the rest is releases_storage.test.ts).

const RIDER = "rider-6s";
const OWNER = "owner-6s";
const SELLER = "s6s";
const boss: Actor = { uid: "boss", role: "super_admin", email: null };
const catalogStaff: Actor = { uid: "cat-1", role: "catalog", email: null };
const opsStaff: Actor = { uid: "ops-1", role: "ops", email: null };

const call = (uid: string, data: Record<string, unknown>, token: Record<string, unknown> = {}) =>
  ({ auth: { uid, token: { firebase: { sign_in_provider: "password" }, ...token } }, app: { appId: "test" }, data, rawRequest: {} }) as never;
const run = (fn: unknown, uid: string, data: Record<string, unknown>, token?: Record<string, unknown>) =>
  (fn as { run: (r: never) => Promise<unknown> }).run(call(uid, data, token));

const release = (minSupportedVersionCode: number) => ({
  latestVersionCode: 20,
  latestVersionName: "1.2.0",
  minSupportedVersionCode,
  minSupportedVersionName: "1.1.0",
  forceUpdate: false,
  apkUrl: "https://firebasestorage.googleapis.com/v0/b/x/o/releases%2Frider%2F20%2Fa.apk?alt=media",
  sha256: "a".repeat(64),
  sizeBytes: 1000,
  certSha256: "b".repeat(64),
  releaseNotes: { en: "", bn: "", hi: "", pa: "" },
  rolloutPercent: 100,
  publishedBy: "boss",
});

async function seedReleases(enforce: { seller?: boolean; rider?: boolean }) {
  await db.doc(APP_RELEASES_DOC).set({
    seller: release(10),
    rider: release(10),
    serverEnforce: { seller: enforce.seller === true, rider: enforce.rider === true },
  });
  clearAppReleasesCache();
}

async function seedPartners() {
  await db.doc(`riders/${RIDER}`).set({ status: "approved", serviceAreaId: AREA, presence: { online: true } });
  await db.doc(`sellers/${SELLER}`).set({ status: "approved", model: "subscription", serviceAreaId: AREA, fulfilment: "seller_shop" });
  await db.doc(`sellerUsers/${OWNER}`).set({ sellerId: SELLER, role: "owner" });
}

/** An order the rider already holds, on the way to the customer. */
async function heldOrder(id = "o-held") {
  await db.doc(`orders/${id}`).set({
    riderId: RIDER,
    status: "out_for_delivery",
    riderStage: "picked_up",
    address: { lat: 23.4, lng: 86.4 },
  });
  return id;
}

/** An order this seller accepted and is packing. */
async function acceptedOrder(id = "o-pack") {
  await db.doc(`orders/${id}`).set({ status: "placed", sellerIds: [SELLER], sellerStatus: { [SELLER]: "accepted" }, pickups: {} });
  return id;
}

beforeEach(async () => {
  await resetData();
  clearAppReleasesCache();
  clearFeaturesCache();
  await seedPartners();
});

afterAll(() => {
  clearAppReleasesCache();
  clearFeaturesCache();
});

/** The refusal reason, or "ok": shows whether a call got past the gate. */
const outcome = (p: Promise<unknown>) => p.then(
  () => "ok",
  (e: Error) => e.message,
);
const GATE = ["UPGRADE_REQUIRED", "MAINTENANCE"];

describe("server minimum version (S1–S3), block only going online", () => {
  it("S1: enforce on, old _vc: going online is refused with UPGRADE_REQUIRED", async () => {
    await seedReleases({ seller: true, rider: true });
    await expect(run(riderSetOnline, RIDER, { online: true, _vc: 9 })).rejects.toMatchObject({
      code: "failed-precondition",
      message: "UPGRADE_REQUIRED",
    });
    await expect(run(sellerSetOnline, OWNER, { online: true, _vc: 9 })).rejects.toMatchObject({
      code: "failed-precondition",
      message: "UPGRADE_REQUIRED",
    });
    // At or above the minimum gets past the gate (the rider then needs a position).
    expect(await outcome(run(riderSetOnline, RIDER, { online: true, _vc: 10 }))).not.toBe("UPGRADE_REQUIRED");
    await expect(run(sellerSetOnline, OWNER, { online: true, _vc: 25 })).resolves.toEqual({ online: true });
  });

  it("S1: the refusal carries the minimum and where to get the build", async () => {
    await seedReleases({ rider: true });
    const err = (await run(riderSetOnline, RIDER, { online: true, _vc: 3 }).catch((e) => e)) as { details: Record<string, string> };
    expect(err.details).toMatchObject({ minSupportedVersionCode: 10, latestVersionName: "1.2.0" });
    expect(err.details.apkUrl).toMatch(/^https:\/\/firebasestorage\.googleapis\.com\//);
  });

  it("S2: enforce on, an old build finishes the order it holds and its other job steps", async () => {
    await seedReleases({ seller: true, rider: true });
    const id = await heldOrder();
    const res = (await run(riderArrived, RIDER, { orderId: id, _vc: 1 })) as Record<string, unknown>;
    expect(res.ok).toBe(true);
    expect((await db.doc(`orders/${id}`).get()).get("riderStage")).toBe("at_customer");
    await expect(run(riderPing, RIDER, { lat: 23.33, lng: 86.36 })).resolves.toBeDefined();
    await db.doc(`riders/${RIDER}`).update({ "presence.activeOrderId": null });
    await expect(run(riderSetOnline, RIDER, { online: false })).resolves.toEqual({ online: false });
    const o = await acceptedOrder();
    await expect(run(sellerMarkReady, OWNER, { orderId: o })).resolves.toMatchObject({ ok: true });
    await expect(run(sellerReportIssue, OWNER, { orderId: o, note: "Milk leaking" })).resolves.toEqual({ ok: true });
    await expect(run(sellerSetOnline, OWNER, { online: false })).resolves.toEqual({ online: false });
  });

  it("S2: offers and orders already routed to the partner: accept and decline pass the gate", async () => {
    await seedReleases({ seller: true, rider: true });
    await db.doc(`orders/o-new`).set({ status: "placed", sellerIds: [SELLER], sellerStatus: { [SELLER]: "pending" }, pickups: {} });
    await expect(run(sellerAcceptOrder, OWNER, { orderId: "o-new", _vc: 1 })).resolves.toEqual({ ok: true, status: "accepted" });
    expect(GATE).not.toContain(await outcome(run(sellerRejectOrder, OWNER, { orderId: "o-new", reason: "too_busy" })));
    for (const accept of [true, false]) {
      expect(GATE).not.toContain(await outcome(run(riderRespondOffer, RIDER, { orderId: "o-x", accept })));
      expect(GATE).not.toContain(await outcome(run(riderRespondReturnOffer, RIDER, { returnId: "r-x", accept })));
    }
  });

  it("S2: break, cancelling a slot and removing a login are never gated", async () => {
    await seedReleases({ seller: true, rider: true });
    await expect(run(riderBreak, RIDER, { minutes: 0 })).resolves.toEqual({ onBreakUntil: null });
    expect(GATE).not.toContain(await outcome(run(riderCancelSlot, RIDER, { date: "2026-12-14", start: "09:00" })));
    expect(GATE).not.toContain(await outcome(run(sellerRemoveStaff, OWNER, { uid: "nobody" })));
  });

  it("S3: missing _vc is allowed with enforce off, refused with enforce on", async () => {
    await seedReleases({});
    expect(await outcome(run(riderSetOnline, RIDER, { online: true }))).not.toBe("UPGRADE_REQUIRED");
    await expect(run(sellerSetOnline, OWNER, { online: true })).resolves.toEqual({ online: true });
    await seedReleases({ seller: true, rider: true });
    await expect(run(riderSetOnline, RIDER, { online: true })).rejects.toThrow("UPGRADE_REQUIRED");
    await expect(run(sellerSetOnline, OWNER, { online: true })).rejects.toThrow("UPGRADE_REQUIRED");
    // A non-integer _vc counts as missing.
    await expect(run(sellerSetOnline, OWNER, { online: true, _vc: "99" })).rejects.toThrow("UPGRADE_REQUIRED");
  });

  it("S3: enforce applies per app, and not at all with no release doc", async () => {
    await seedReleases({ rider: true });
    await expect(run(sellerSetOnline, OWNER, { online: true })).resolves.toEqual({ online: true });
    await expect(run(riderSetOnline, RIDER, { online: true })).rejects.toThrow("UPGRADE_REQUIRED");
    await db.doc(APP_RELEASES_DOC).delete();
    clearAppReleasesCache();
    expect(await outcome(run(riderSetOnline, RIDER, { online: true }))).not.toBe("UPGRADE_REQUIRED");
  });
});

describe("gate fails open", () => {
  afterEach(() => {
    gateReaders.releases = () => getAppReleases();
    gateReaders.features = () => getFeatures();
  });

  it("a malformed config/appReleases doc enforces nothing", async () => {
    await db.doc(APP_RELEASES_DOC).set({ seller: "1.2.0", rider: { latestVersionCode: "x" }, serverEnforce: "yes" });
    clearAppReleasesCache();
    await expect(run(sellerSetOnline, OWNER, { online: true })).resolves.toEqual({ online: true });
    // Enforce on but the app's release is unreadable: still allowed.
    await db.doc(APP_RELEASES_DOC).set({ seller: { latestVersionCode: 0 }, serverEnforce: { seller: true } });
    clearAppReleasesCache();
    await expect(run(sellerSetOnline, OWNER, { online: true })).resolves.toEqual({ online: true });
  });

  it("a failed config read lets the call through", async () => {
    await seedReleases({ seller: true });
    await updateFeatures(boss, { maintenance: { partners: true } });
    gateReaders.features = () => Promise.reject(new Error("unavailable"));
    gateReaders.releases = () => Promise.reject(new Error("unavailable"));
    await expect(run(sellerSetOnline, OWNER, { online: true })).resolves.toEqual({ online: true });
    // Only the releases read failing: maintenance still applies.
    gateReaders.features = () => getFeatures();
    await expect(run(sellerSetOnline, OWNER, { online: true })).rejects.toThrow("MAINTENANCE");
    // Only the features read failing: the minimum version still applies.
    await updateFeatures(boss, { maintenance: { partners: false } });
    gateReaders.features = () => Promise.reject(new Error("unavailable"));
    gateReaders.releases = () => getAppReleases();
    await expect(run(sellerSetOnline, OWNER, { online: true })).rejects.toThrow("UPGRADE_REQUIRED");
  });
});

describe("partner maintenance (R4)", () => {
  it("refuses going online with MAINTENANCE; offers, accepts and job steps still work", async () => {
    await updateFeatures(boss, { maintenance: { partners: true, message: "Back at 6" } });
    await expect(run(riderSetOnline, RIDER, { online: true, _vc: 50 })).rejects.toMatchObject({ code: "unavailable", message: "MAINTENANCE" });
    await expect(run(sellerSetOnline, OWNER, { online: true, _vc: 50 })).rejects.toMatchObject({
      code: "unavailable",
      message: "MAINTENANCE",
      details: { message: "Back at 6" },
    });
    const id = await heldOrder();
    await expect(run(riderArrived, RIDER, { orderId: id })).resolves.toMatchObject({ ok: true });
    await db.doc(`orders/o-new`).set({ status: "placed", sellerIds: [SELLER], sellerStatus: { [SELLER]: "pending" }, pickups: {} });
    await expect(run(sellerAcceptOrder, OWNER, { orderId: "o-new" })).resolves.toEqual({ ok: true, status: "accepted" });
    expect(GATE).not.toContain(await outcome(run(riderRespondOffer, RIDER, { orderId: "o-x", accept: true })));
    const o = await acceptedOrder();
    await expect(run(sellerMarkReady, OWNER, { orderId: o })).resolves.toMatchObject({ ok: true });
    await expect(run(sellerRegisterDevice, OWNER, { token: "t".repeat(30) })).resolves.toEqual({ ok: true });
    await expect(run(riderBreak, RIDER, { minutes: 0 })).resolves.toEqual({ onBreakUntil: null });
  });

  it("customer maintenance alone doesn't stop partners, and partners off restores them", async () => {
    await updateFeatures(boss, { maintenance: { enabled: true } });
    await expect(run(sellerSetOnline, OWNER, { online: true })).resolves.toEqual({ online: true });
    await updateFeatures(boss, { maintenance: { partners: true } });
    await expect(run(sellerSetOnline, OWNER, { online: true })).rejects.toThrow("MAINTENANCE");
    await updateFeatures(boss, { maintenance: { partners: false } });
    await expect(run(sellerSetOnline, OWNER, { online: true })).resolves.toEqual({ online: true });
  });

  it("adminUpdateFeatures validates maintenance.partners", async () => {
    await expect(updateFeatures(boss, { maintenance: { partners: "yes" } })).rejects.toThrow("Invalid maintenance.partners");
    const f = await updateFeatures(boss, { maintenance: { partners: true } });
    expect(f.maintenance).toEqual({ enabled: false, message: "", partners: true });
  });
});

describe("device registration version census", () => {
  it("seller device stores appVersionCode from _vc (null when missing)", async () => {
    await run(sellerRegisterDevice, OWNER, { token: "a".repeat(30), platform: "android", _vc: 42, _app: "seller" });
    await run(sellerRegisterDevice, OWNER, { token: "b".repeat(30), platform: "android" });
    const docs = (await db.collection(`sellers/${SELLER}/devices`).get()).docs;
    const byToken = new Map(docs.map((d) => [d.get("token"), d.get("appVersionCode")]));
    expect(byToken.get("a".repeat(30))).toBe(42);
    expect(byToken.get("b".repeat(30))).toBeNull();
  });

  it("rider registration stores appVersionCode next to appVersion", async () => {
    await run(riderRegisterDevice, RIDER, { token: "tok-1", appVersion: "1.2.0", _vc: 21, _app: "rider" });
    const r = (await db.doc(`riders/${RIDER}`).get()).data()!;
    expect(r.appVersion).toBe("1.2.0");
    expect(r.appVersionCode).toBe(21);
  });

  it("seller registration is version-gated with enforce on (audit R-2); rider's stays exempt", async () => {
    await seedReleases({ seller: true, rider: true });
    await expect(run(sellerRegisterDevice, OWNER, { token: "c".repeat(30) })).rejects.toThrow("UPGRADE_REQUIRED");
    await expect(run(sellerRegisterDevice, OWNER, { token: "c".repeat(30), _vc: 9999 })).resolves.toEqual({ ok: true });
    await expect(run(riderRegisterDevice, RIDER, { token: "tok-2" })).resolves.toEqual({ ok: true });
  });
});

describe("seller inbox for staff listing / stock edits (§2.6)", () => {
  const inbox = async () =>
    (await db.collection(`sellers/${SELLER}/inbox`).get()).docs.map((d) => d.data());
  const save = (over: Record<string, unknown>) =>
    adminSaveListingFor(catalogStaff, { sellerId: SELLER, productId: "p-milk", variantId: "v-milk", ...over });

  it("adds a row when the price changes, not on a save that keeps it", async () => {
    await save({ sellerPricePaise: 6000, isActive: true });
    let rows = await inbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "price_changed",
      orderId: "",
      title: "Price changed by Zyppi",
      productId: "p-milk",
      variantId: "v-milk",
      read: false,
    });
    expect(rows[0].body).toContain("Toned Milk 1 L");
    expect(rows[0].expireAt).toBeDefined();
    expect(rows[0].at).toBeDefined();
    // Same price again, and an on/off switch only: no new row.
    await save({ sellerPricePaise: 6000 });
    await save({ isActive: false });
    expect(await inbox()).toHaveLength(1);
    await save({ sellerPricePaise: 6200 });
    rows = await inbox();
    expect(rows).toHaveLength(2);
  });

  it("adds one row per seller when staff change its stock; none when unchanged or for Zyppi's stock", async () => {
    await db.doc(`stores/seller_${SELLER}`).set({ serviceAreaId: AREA, sellerId: SELLER, isActive: true });
    const row = (value: number, storeId = `seller_${SELLER}`) => ({ storeId, productId: "p-milk", variantId: "v-milk", mode: "set", value });
    await adjustStock(opsStaff, { items: [row(5)], reason: "count" });
    let rows = await inbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "stock_changed", orderId: "", title: "Stock updated by Zyppi", rows: "1", read: false });
    expect(rows[0].body).toContain("Toned Milk 1 L: stock is now 5");
    // A count that changes nothing, and Zyppi's own store: no row.
    await adjustStock(opsStaff, { items: [row(5)], reason: "count" });
    await adjustStock(opsStaff, { items: [row(9, "store-a")], reason: "count" });
    rows = await inbox();
    expect(rows).toHaveLength(1);
  });

  it("the seller's own stock change writes no inbox row", async () => {
    await db.doc(`stores/seller_${SELLER}`).set({ serviceAreaId: AREA, sellerId: SELLER, isActive: true });
    await adjustStock(
      { uid: OWNER, email: null, seller: { sellerId: SELLER, storeId: `seller_${SELLER}` } },
      { items: [{ productId: "p-milk", variantId: "v-milk", mode: "set", value: 7 }], reason: "count" },
    );
    expect(await inbox()).toHaveLength(0);
  });
});

describe("release admin callables without Storage (S4, part)", () => {
  const valid = {
    app: "rider",
    versionCode: 21,
    versionName: "1.2.1",
    minSupportedVersionCode: 10,
    minSupportedVersionName: "1.1.0",
    forceUpdate: false,
    rolloutPercent: 100,
    notes: { en: "Fixes" },
    certSha256: "c".repeat(64),
  };

  it("refuses non-super_admin staff and partners", async () => {
    await expect(run(adminPublishRelease, "ops-1", valid, { role: "ops" })).rejects.toMatchObject({ code: "permission-denied" });
    await expect(run(adminPublishRelease, RIDER, valid)).rejects.toMatchObject({ code: "permission-denied" });
    await expect(run(adminSetServerEnforce, "ops-1", { app: "rider", on: true }, { role: "ops" })).rejects.toMatchObject({
      code: "permission-denied",
    });
  });

  it("refuses each bad field with its own code", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ app: "customer" }, "BAD_APP"],
      [{ versionCode: 0 }, "BAD_VERSION_CODE"],
      [{ versionCode: 1.5 }, "BAD_VERSION_CODE"],
      [{ versionName: "1.2" }, "BAD_VERSION_NAME"],
      [{ minSupportedVersionCode: 0 }, "BAD_MIN_VERSION_CODE"],
      [{ minSupportedVersionCode: 22 }, "BAD_MIN_VERSION_CODE"],
      [{ minSupportedVersionName: "v1.1.0" }, "BAD_MIN_VERSION_NAME"],
      [{ forceUpdate: "no" }, "BAD_FORCE_UPDATE"],
      [{ rolloutPercent: 101 }, "BAD_ROLLOUT"],
      [{ rolloutPercent: -1 }, "BAD_ROLLOUT"],
      [{ notes: { fr: "x" } }, "BAD_NOTES"],
      [{ certSha256: "abc" }, "BAD_CERT_SHA256"],
      [{ allowCertChange: "yes" }, "BAD_ALLOW_CERT_CHANGE"],
      [{ minSupportedVersionName: "1.10.0", versionName: "1.9.0" }, "MIN_NAME_ABOVE_LATEST"],
    ];
    for (const [over, reason] of cases) {
      await expect(run(adminPublishRelease, "boss", { ...valid, ...over }, { role: "super_admin" })).rejects.toMatchObject({
        code: "invalid-argument",
        message: reason,
      });
    }
  });

  it("server enforce: needs a release to turn on; audited", async () => {
    await expect(setServerEnforce(boss, { app: "rider", on: true })).rejects.toThrow("NO_RELEASE");
    await expect(setServerEnforce(boss, { app: "bike", on: true })).rejects.toThrow("BAD_APP");
    await expect(setServerEnforce(boss, { app: "rider", on: "yes" })).rejects.toThrow("BAD_ON");
    await seedReleases({});
    await expect(run(adminSetServerEnforce, "boss", { app: "rider", on: true }, { role: "super_admin" })).resolves.toMatchObject({
      app: "rider",
      on: true,
    });
    const doc = (await db.doc(APP_RELEASES_DOC).get()).data()!;
    expect(doc.serverEnforce).toEqual({ seller: false, rider: true });
    expect(doc.rider.latestVersionCode).toBe(20);
    const audit = await db.collection("auditLogs").where("action", "==", "release.serverEnforce").get();
    expect(audit.size).toBe(1);
    expect(audit.docs[0].data()).toMatchObject({ actorUid: "boss", before: { on: false }, after: { on: true } });
    // The cache was cleared on this instance: the gate applies at once.
    await expect(run(riderSetOnline, RIDER, { online: true })).rejects.toThrow("UPGRADE_REQUIRED");
  });
});

describe("offline sweep when enforce is switched on (Amendment (c))", () => {
  const presence = (over: Record<string, unknown>) => ({ online: true, onlineSince: Timestamp.fromMillis(Date.now() - 30 * 60_000), ...over });
  const rider = (id: string, appVersionCode: number | null, over: Record<string, unknown> = {}) =>
    db.doc(`riders/${id}`).set({
      status: "approved",
      serviceAreaId: AREA,
      ...(appVersionCode === null ? {} : { appVersionCode }),
      presence: presence(over),
    });
  const riderDoc = async (id: string) => (await db.doc(`riders/${id}`).get()).data()!;

  it("sets old online riders offline; keeps current ones and those on a job; audits the counts", async () => {
    await seedReleases({});
    await db.doc(`riders/${RIDER}`).delete();
    await rider("r-old", 5);
    await rider("r-none", null);
    await rider("r-new", 20);
    await rider("r-job", 5, { activeOrderId: "o-1" });
    await rider("r-ret", 5, { activeReturnId: "ret-1" });
    await db.doc("riders/r-off").set({ status: "approved", appVersionCode: 5, presence: { online: false, offlineReason: "rider" } });
    const res = await setServerEnforce(boss, { app: "rider", on: true });
    expect(res.swept).toEqual({ riders: 2, sellers: 0, sellerDevices: 0, skippedActive: 2, failed: 0, truncated: false });
    expect(res.rerunAfterMs).toBe(60_000);
    for (const id of ["r-old", "r-none"]) {
      const p = (await riderDoc(id)).presence;
      expect(p).toMatchObject({ online: false, onlineSince: null, offlineReason: "upgrade_required" });
    }
    expect((await riderDoc("r-new")).presence.online).toBe(true);
    expect((await riderDoc("r-job")).presence.online).toBe(true);
    expect((await riderDoc("r-ret")).presence.online).toBe(true);
    expect((await riderDoc("r-off")).presence.offlineReason).toBe("rider");
    // Login minutes of the swept session were counted, as "Go offline" does.
    const days = await db.collection("riders/r-old/days").get();
    expect(days.docs[0]?.get("onlineMinutes")).toBeGreaterThanOrEqual(29);
    const audit = await db.collection("auditLogs").where("action", "==", "release.serverEnforce").get();
    expect(audit.docs[0].get("after")).toMatchObject({ on: true, minSupportedVersionCode: 10, swept: res.swept });
  });

  it("a ping afterwards doesn't bring a swept rider back online", async () => {
    await seedReleases({});
    await db.doc(`riders/${RIDER}`).update({ appVersionCode: 3, "presence.lat": 23.33, "presence.lng": 86.36 });
    await setServerEnforce(boss, { app: "rider", on: true });
    expect((await riderDoc(RIDER)).presence.online).toBe(false);
    const state = (await run(riderPing, RIDER, { lat: 23.331, lng: 86.361, _vc: 3 })) as Record<string, unknown>;
    expect(state.online).toBe(false);
    expect((await riderDoc(RIDER)).presence.online).toBe(false);
    // And going online is refused for that build.
    await expect(run(riderSetOnline, RIDER, { online: true, lat: 23.33, lng: 86.36, _vc: 3 })).rejects.toThrow("UPGRADE_REQUIRED");
  });

  it("sets a shop offline only when every device is old (or it has none)", async () => {
    await seedReleases({});
    const shop = async (id: string, isOnline: boolean, codes: (number | null)[]) => {
      await db.doc(`sellers/${id}`).set({ status: "approved", isOnline });
      for (const [i, c] of codes.entries()) {
        await db.doc(`sellers/${id}/devices/d${i}`).set({ token: `t${i}`, uid: "u", ...(c === null ? {} : { appVersionCode: c }) });
      }
    };
    await shop("shop-old", true, [5, null]);
    await shop("shop-mixed", true, [5, 12]);
    await shop("shop-none", true, []);
    await shop("shop-off", false, [1]);
    const res = await setServerEnforce(boss, { app: "seller", on: true });
    expect(res.swept).toEqual({ riders: 0, sellers: 2, sellerDevices: 3, skippedActive: 0, failed: 0, truncated: false });
    const get = async (id: string) => (await db.doc(`sellers/${id}`).get()).data()!;
    expect(await get("shop-old")).toMatchObject({ isOnline: false, onlineChangedBy: "boss" });
    expect((await get("shop-none")).isOnline).toBe(false);
    expect((await get("shop-mixed")).isOnline).toBe(true);
    expect((await get("shop-off")).onlineChangedBy).toBeUndefined();
    // Old devices are forgotten (audit R-2): the mixed shop keeps only its current phone.
    const ids = async (id: string) => (await db.collection(`sellers/${id}/devices`).get()).docs.map((d) => d.id);
    expect(await ids("shop-mixed")).toEqual(["d1"]);
    expect(await ids("shop-old")).toEqual([]);
    expect(await ids("shop-off")).toEqual(["d0"]);
    // Riders are untouched by a seller switch.
    expect((await riderDoc(RIDER)).presence.online).toBe(true);
  });

  it("switching off sweeps nothing", async () => {
    await seedReleases({ rider: true });
    await rider("r-old", 5);
    const res = await setServerEnforce(boss, { app: "rider", on: false });
    expect(res.swept).toBeNull();
    expect(res.rerunAfterMs).toBeUndefined();
    expect((await riderDoc("r-old")).presence.online).toBe(true);
    const audit = await db.collection("auditLogs").where("action", "==", "release.serverEnforce").get();
    expect(audit.docs[0].get("after")).toMatchObject({ on: false, swept: null });
  });

  it("race: a rider who takes a job after the page read stays online", async () => {
    await seedReleases({});
    await db.doc(`riders/${RIDER}`).delete();
    await rider("r-race", 5);
    await rider("r-idle", 5);
    const res = await setServerEnforce(boss, { app: "rider", on: true }, {
      // The old build accepts an offer (exempt) between the page read and the sweep's write.
      afterPageRead: () => db.doc("riders/r-race").update({ "presence.activeOrderId": "o-late", "presence.offerOrderId": null }),
    });
    expect(res.swept).toMatchObject({ riders: 1, skippedActive: 1, failed: 0 });
    expect((await riderDoc("r-race")).presence).toMatchObject({ online: true, activeOrderId: "o-late" });
    expect((await riderDoc("r-race")).presence.offlineReason).toBeUndefined();
    expect((await riderDoc("r-idle")).presence.online).toBe(false);
  });

  it("a rider holding a pending offer is left for the re-run, not declined for them", async () => {
    await seedReleases({});
    await db.doc(`riders/${RIDER}`).delete();
    await rider("r-offer", 5, { offerOrderId: "o-offered" });
    const res = await setServerEnforce(boss, { app: "rider", on: true });
    expect(res.swept).toMatchObject({ riders: 0, skippedActive: 1 });
    expect((await riderDoc("r-offer")).presence).toMatchObject({ online: true, offerOrderId: "o-offered" });
  });

  it("one partner failing is counted; the rest are swept and the audit has the counts", async () => {
    await seedReleases({});
    for (const id of ["shop-a", "shop-b", "shop-c"]) await db.doc(`sellers/${id}`).set({ status: "approved", isOnline: true });
    const res = await setServerEnforce(boss, { app: "seller", on: true }, {
      // shop-b disappears after the page read: its update fails (NOT_FOUND).
      afterPageRead: () => db.doc("sellers/shop-b").delete(),
    });
    expect(res.swept).toEqual({ riders: 0, sellers: 2, sellerDevices: 0, skippedActive: 0, failed: 1, truncated: false });
    expect((await db.doc("sellers/shop-a").get()).get("isOnline")).toBe(false);
    expect((await db.doc("sellers/shop-c").get()).get("isOnline")).toBe(false);
    const audit = await db.collection("auditLogs").where("action", "==", "release.serverEnforce").get();
    expect(audit.docs[0].get("after.swept")).toEqual(res.swept);
  });

  it("a sweep that stops early still audits the counts so far", async () => {
    await seedReleases({});
    await expect(
      setServerEnforce(boss, { app: "rider", on: true }, { afterPageRead: () => Promise.reject(new Error("read failed")) }),
    ).rejects.toMatchObject({ code: "internal", message: "SWEEP_FAILED" });
    const audit = await db.collection("auditLogs").where("action", "==", "release.serverEnforce").get();
    expect(audit.docs[0].get("after")).toMatchObject({ on: true, swept: { riders: 0, failed: 0 }, sweepError: "Error: read failed" });
    // The switch itself is on.
    expect((await db.doc(APP_RELEASES_DOC).get()).get("serverEnforce.rider")).toBe(true);
  });
});
