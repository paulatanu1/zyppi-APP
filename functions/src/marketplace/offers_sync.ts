import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { onDocumentWritten } from "firebase-functions/firestore";
import { onSchedule } from "firebase-functions/scheduler";
import { onTaskDispatched } from "firebase-functions/tasks";
import { MAX_TASK_AHEAD_MS, enqueueSafely, scheduleFor, taskId } from "../shared/tasks";
import { PRODUCTS, type Variant } from "../catalog/model";
import { db } from "../shared/firebase";
import { ttlCache } from "../shared/ttl_cache";
import {
  LISTINGS,
  MARKETPLACE_CONFIG_DOC,
  OFFERS,
  SELLERS,
  SELLER_PROFILES,
  ZYPPI_SELLER_ID,
  publicSellerProfile,
} from "./model";
import {
  type BuiltOffers,
  type ListingLite,
  type StoreLite,
  buildOffers,
  readListing,
  readSellerLite,
  stockIdsNeeded,
} from "./offers";
import { nextPriceChangeAt } from "./pricing";
import { type MarketplaceConfig, marketplaceConfigFrom, sellerRankKey } from "./ranking";

/**
 * Keeps offers/{id} and products/{id}.{areaBest, rank} in step with
 * listings, stock, sellers, stores and the product (docs/MARKETPLACE.md).
 * Everything is rebuilt per product and only what changed is written, so
 * the product trigger (which this also fires) settles at once.
 *
 * Cost (Batch 7, B7-0/B7-1): the areas, stores and config every rebuild
 * needs are read once per run (RebuildContext), or kept a minute per
 * instance for single-product triggers behind a 1-read version check
 * (config/offersContext, bumped by store edits: QA D-1); a seller-doc change rebuilds only
 * when its rank key moves (sellerRankKey), the rest waits for the nightly
 * re-rank; `updatedAt` is bumped only when `areaBest` (what the app reads)
 * changes. Each run logs one `offers.rebuild` line (Logs Explorer:
 * jsonPayload.event="offers.rebuild").
 */

/** Stable JSON (sorted keys) for change detection. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object" && !(v instanceof Timestamp)) {
    return `{${Object.keys(v as object)
      .filter((k) => k !== "updatedAt")
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** What every product rebuild needs that isn't about the product. */
export interface RebuildContext {
  stores: StoreLite[];
  activeAreaIds: string[];
  cfg: MarketplaceConfig;
  /** config/offersContext.version when this was read (QA D-1). */
  version: number;
}

/**
 * config/offersContext {version}: bumped by onStoreWritten before it
 * rebuilds, so every instance's cached context (stores) is dropped at its
 * next single-product rebuild instead of up to a minute later (QA D-1).
 * Server-only: firestore.rules closes config/* except the docs it lists,
 * and no app reads it.
 */
export const OFFERS_CONTEXT_DOC = "config/offersContext";

const versionOf = (snap: FirebaseFirestore.DocumentSnapshot) => {
  const v = snap.get("version");
  return typeof v === "number" ? v : 0;
};

/** Tells every instance its cached rebuild context is out of date. */
export async function bumpOffersContextVersion(): Promise<void> {
  await db.doc(OFFERS_CONTEXT_DOC).set({ version: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
}

/** Counters for the `offers.rebuild` log line (B7-0). */
export interface RebuildStats {
  productsRebuilt: number;
  /** Documents read (a query that returns nothing is billed as one). */
  readsEstimate: number;
  /** Offer docs written or deleted. */
  offersWritten: number;
  /** Products whose areaBest changed (updatedAt bumped: the app's delta sync). */
  updatedAtBumped: number;
  /** Products whose rank alone changed (written without updatedAt). */
  rankOnlyWrites: number;
}

export const newRebuildStats = (): RebuildStats => ({
  productsRebuilt: 0,
  readsEstimate: 0,
  offersWritten: 0,
  updatedAtBumped: 0,
  rankOnlyWrites: 0,
});

const billed = (docs: number) => Math.max(1, docs);

export async function loadRebuildContext(stats?: RebuildStats): Promise<RebuildContext> {
  // The version first: a store edit landing during this load leaves a
  // context older than its version only in the safe direction (re-read).
  const versionSnap = await db.doc(OFFERS_CONTEXT_DOC).get();
  const [areas, stores, cfgSnap] = await Promise.all([
    db.collection("serviceAreas").get(),
    db.collection("stores").get(),
    db.doc(MARKETPLACE_CONFIG_DOC).get(),
  ]);
  if (stats) stats.readsEstimate += billed(areas.size) + billed(stores.size) + 2;
  return {
    stores: stores.docs.map((s) => ({
      id: s.id,
      serviceAreaId: String(s.get("serviceAreaId") ?? ""),
      isActive: s.get("isActive") === true,
      sellerId: (s.get("sellerId") as string | undefined) ?? null,
    })),
    activeAreaIds: areas.docs.filter((a) => a.get("isActive") === true).map((a) => a.id),
    cfg: marketplaceConfigFrom(cfgSnap.data()),
    version: versionOf(versionSnap),
  };
}

/** How long a single-product trigger reuses the context on one instance. */
export const REBUILD_CONTEXT_TTL_MS = 60_000;

/** Off under the emulator unless a test turns it on (setRebuildContextCacheForTests). */
let cacheOverride: boolean | null = null;
const contextCache = ttlCache(
  REBUILD_CONTEXT_TTL_MS,
  () => loadRebuildContext(),
  () => cacheOverride ?? !process.env.FIRESTORE_EMULATOR_HOST,
);

/** Emulator tests: force the per-instance context cache on (true), off, or back to default (null). */
export function setRebuildContextCacheForTests(on: boolean | null): void {
  cacheOverride = on;
  contextCache.clear();
}

/**
 * Single-product triggers: the cached context (up to a minute old) after
 * a 1-read check that config/offersContext.version hasn't moved; a store
 * edit bumps it, so this instance re-reads the stores at once (QA D-1).
 * Service areas and config/marketplace may still be up to a minute old.
 */
async function cachedRebuildContext(stats: RebuildStats): Promise<RebuildContext> {
  const hit = contextCache.peek();
  if (hit) {
    const current = versionOf(await db.doc(OFFERS_CONTEXT_DOC).get());
    stats.readsEstimate += 1;
    if (current === hit.version) return hit;
  }
  const ctx = await loadRebuildContext(stats);
  contextCache.set(ctx);
  return ctx;
}

/**
 * Store / seller / whole-catalogue runs (and scripts): always a fresh read,
 * which then also serves this instance's single-product triggers.
 */
async function freshRebuildContext(stats: RebuildStats): Promise<RebuildContext> {
  const ctx = await loadRebuildContext(stats);
  contextCache.set(ctx);
  return ctx;
}

/** Between emulator tests, and after a write that must show at once. */
export function clearRebuildContextCache(): void {
  contextCache.clear();
  marketplaceConfigCache.clear();
}

/** config/marketplace alone (1 read), for the seller trigger's rank key. */
const marketplaceConfigCache = ttlCache(REBUILD_CONTEXT_TTL_MS, async () =>
  marketplaceConfigFrom((await db.doc(MARKETPLACE_CONFIG_DOC).get()).data()),
);

function logRebuild(trigger: string, stats: RebuildStats, extra: Record<string, unknown> = {}): void {
  logger.info("offers.rebuild", { event: "offers.rebuild", trigger, ...stats, ...extra });
}

/**
 * Rebuilds one product's offers. Returns how many offer docs changed.
 * Called alone (a trigger), it uses the cached context and logs its own
 * `offers.rebuild` line; a run over many products passes `ctx` and
 * `stats` and logs once itself.
 */
export async function rebuildProductOffers(
  productId: string,
  now = new Date(),
  opts: { ctx?: RebuildContext; stats?: RebuildStats; trigger?: string } = {},
): Promise<number> {
  const standalone = !opts.stats;
  const stats = opts.stats ?? newRebuildStats();
  const ctx = opts.ctx ?? (await cachedRebuildContext(stats));
  const productRef = db.collection(PRODUCTS).doc(productId);
  const [product, listingsSnap, existing] = await Promise.all([
    productRef.get(),
    db.collection(LISTINGS).where("productId", "==", productId).get(),
    db.collection(OFFERS).where("productId", "==", productId).get(),
  ]);
  stats.productsRebuilt += 1;
  stats.readsEstimate += 1 + billed(listingsSnap.size) + billed(existing.size);

  let built: BuiltOffers = { offers: [], areaBest: {}, rank: {} };
  if (product.exists) {
    const variants = ((product.get("variants") as Variant[] | undefined) ?? []).filter((v) => v?.id);
    const listings: ListingLite[] = listingsSnap.docs.map((d) => readListing(d.id, d.data()));
    const sellerIds = [...new Set([ZYPPI_SELLER_ID, ...listings.map((l) => l.sellerId)])];
    const sellerSnaps = await db.getAll(...sellerIds.map((id) => db.collection(SELLERS).doc(id)));
    const sellers = new Map(
      sellerSnaps.flatMap((s) => {
        const lite = readSellerLite(s.data());
        return lite ? [[s.id, lite] as const] : [];
      }),
    );
    const stockIds = stockIdsNeeded({ variants }, ctx.stores, ctx.activeAreaIds, listings);
    const stockSnaps = stockIds.length ? await db.getAll(...stockIds.map((id) => db.collection("inventory").doc(id))) : [];
    stats.readsEstimate += sellerSnaps.length + stockSnaps.length;
    const stock = new Map(stockSnaps.map((s) => [s.id, (s.get("quantity") as number | undefined) ?? 0]));
    built = buildOffers({
      product: { id: productId, isActive: product.get("isActive") === true, variants },
      activeAreaIds: ctx.activeAreaIds,
      stores: ctx.stores,
      listings,
      sellers,
      stock,
      now,
      cfg: ctx.cfg,
    });
  }

  const writer = db.bulkWriter();
  let changed = 0;
  const keep = new Set(built.offers.map((o) => o.id));
  const before = new Map(existing.docs.map((d) => [d.id, d.data()]));
  for (const offer of built.offers) {
    const { id, ...data } = offer;
    if (stable(before.get(id)) === stable(data)) continue;
    changed++;
    writer.set(db.collection(OFFERS).doc(id), { ...data, updatedAt: FieldValue.serverTimestamp() });
  }
  for (const id of before.keys()) {
    if (keep.has(id)) continue;
    changed++;
    writer.delete(db.collection(OFFERS).doc(id));
  }
  if (product.exists) {
    const areaBestChanged = stable(product.get("areaBest") ?? {}) !== stable(built.areaBest);
    const rankChanged = stable(product.get("rank") ?? {}) !== stable(built.rank);
    if (areaBestChanged) {
      // update() replaces each map whole (stale areas disappear).
      // updatedAt lets the app's delta catalog sync pick up the new prices.
      writer.update(productRef, { areaBest: built.areaBest, rank: built.rank, updatedAt: FieldValue.serverTimestamp() });
      stats.updatedAtBumped += 1;
    } else if (rankChanged) {
      // Only the sort score moved: the app never reads `rank`, so no
      // updatedAt (which would make every customer re-download it).
      writer.update(productRef, { rank: built.rank });
      stats.rankOnlyWrites += 1;
    }
  }
  await writer.close();
  stats.offersWritten += changed;
  if (standalone) logRebuild(opts.trigger ?? "product", stats, { productId });
  return changed;
}

/** Rebuilds `ids` with one fresh context, five at a time; one log line. */
async function rebuildProducts(
  ids: string[],
  trigger: string,
  now: Date,
  stats = newRebuildStats(),
  extra: Record<string, unknown> = {},
): Promise<number> {
  const ctx = await freshRebuildContext(stats);
  let changed = 0;
  for (let i = 0; i < ids.length; i += 5) {
    const counts = await Promise.all(ids.slice(i, i + 5).map((id) => rebuildProductOffers(id, now, { ctx, stats })));
    changed += counts.reduce((a, b) => a + b, 0);
  }
  logRebuild(trigger, stats, extra);
  return changed;
}

/** Every product (store or Zyppi-wide changes), a few at a time. */
export async function rebuildAllOffers(now = new Date(), trigger = "all"): Promise<{ products: number; changed: number }> {
  const stats = newRebuildStats();
  const ids = (await db.collection(PRODUCTS).select().get()).docs.map((d) => d.id);
  stats.readsEstimate += billed(ids.length);
  const changed = await rebuildProducts(ids, trigger, now, stats);
  return { products: ids.length, changed };
}

async function sellerProductIds(sellerId: string, stats: RebuildStats): Promise<string[]> {
  const listings = await db.collection(LISTINGS).where("sellerId", "==", sellerId).select("productId").get();
  stats.readsEstimate += billed(listings.size);
  return [...new Set(listings.docs.map((d) => d.get("productId") as string))];
}

export async function rebuildSellerProducts(sellerId: string, trigger = "seller", now = new Date()): Promise<number> {
  if (sellerId === ZYPPI_SELLER_ID) return (await rebuildAllOffers(now, `${trigger}:zyppi`)).changed;
  const stats = newRebuildStats();
  const ids = await sellerProductIds(sellerId, stats);
  return rebuildProducts(ids, trigger, now, stats, { sellerId });
}

// ------------------------------------------------- nightly exact re-rank

/**
 * Sellers whose rating / stats moved without changing their rank key
 * (onSellerWritten): one doc per seller, cleared by the nightly re-rank.
 * Server only (firestore.rules: everything else is closed).
 */
export const RERANK_QUEUE = "offerRerankQueue";

/**
 * sellerDaily (00:30 IST): rebuilds the offers of every queued seller with
 * their exact rating and stats (D1), longest-waiting first
 * (`firstQueuedAt`, kept across re-queues, so a busy seller re-queued by
 * every order isn't pushed to the back night after night: QA D-7), until
 * `deadlineMs` (sellerDaily passes one measured from its own start) or
 * `budgetMs` from now. A product two sellers share is rebuilt once. A
 * seller whose rebuild fails, or is cut off by the deadline, keeps its
 * doc for the next night and the rest carry on (QA D-6); so does one
 * re-queued while this ran (precondition).
 */
export async function rerankQueuedSellers(
  opts: { maxSellers?: number; budgetMs?: number; deadlineMs?: number } = {},
  now = new Date(),
): Promise<{ sellers: number; products: number; left: number; failed: number }> {
  const deadline = opts.deadlineMs ?? Date.now() + (opts.budgetMs ?? 240_000);
  const late = () => Date.now() > deadline;
  if (late()) return { sellers: 0, products: 0, left: 0, failed: 0 };
  const queued = await db.collection(RERANK_QUEUE).orderBy("firstQueuedAt").limit(opts.maxSellers ?? 300).get();
  if (queued.empty) return { sellers: 0, products: 0, left: 0, failed: 0 };
  const stats = newRebuildStats();
  stats.readsEstimate += queued.size;
  const ctx = await freshRebuildContext(stats);
  const done = new Set<string>();
  let sellers = 0;
  let failed = 0;
  for (const q of queued.docs) {
    if (late()) break;
    try {
      const ids = (await sellerProductIds(q.id, stats)).filter((id) => !done.has(id));
      let finished = true;
      for (let i = 0; i < ids.length; i += 5) {
        if (late()) {
          finished = false;
          break;
        }
        await Promise.all(ids.slice(i, i + 5).map((id) => rebuildProductOffers(id, now, { ctx, stats })));
      }
      if (!finished) break; // stays queued; the products done so far are already right
      ids.forEach((id) => done.add(id));
      await q.ref.delete({ lastUpdateTime: q.updateTime }).catch(() => undefined);
      sellers += 1;
    } catch (e) {
      failed += 1;
      logger.error("offers.rerank seller failed", { sellerId: q.id, error: String(e) });
    }
  }
  const left = queued.size - sellers;
  logRebuild("nightly_rerank", stats, { sellers, left, failed });
  return { sellers, products: done.size, left, failed };
}

/** gRPC codes the queue write handles. */
const ALREADY_EXISTS = 6;
const NOT_FOUND = 5;

/**
 * Queues a seller for the nightly re-rank. `firstQueuedAt` is set only
 * when the doc is created (the nightly orders by it); a re-queue only
 * moves `at`, which changes the update time so a run that read the old
 * doc leaves it queued. No read: create, else update.
 */
export async function queueSellerRerank(sellerId: string): Promise<void> {
  const ref = db.collection(RERANK_QUEUE).doc(sellerId);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await ref.create({ sellerId, at: FieldValue.serverTimestamp(), firstQueuedAt: FieldValue.serverTimestamp() });
      return;
    } catch (e) {
      if ((e as { code?: unknown })?.code !== ALREADY_EXISTS) throw e;
    }
    try {
      await ref.update({ at: FieldValue.serverTimestamp() });
      return;
    } catch (e) {
      // Cleared by the nightly in between: create it again.
      if ((e as { code?: unknown })?.code !== NOT_FOUND) throw e;
    }
  }
}

// ---------------------------------------------------------------- triggers

const productIdOf = (e: { data?: { before?: { get(f: string): unknown }; after?: { get(f: string): unknown } } }) =>
  (e.data?.after?.get("productId") ?? e.data?.before?.get("productId")) as string | undefined;

export const onListingWritten = onDocumentWritten(`${LISTINGS}/{id}`, async (event) => {
  const id = productIdOf(event);
  if (id) await rebuildProductOffers(id, new Date(), { trigger: "listing" });
  // A special discount starts or ends later: a task at that moment.
  const next = event.data?.after?.get("nextPriceChangeAt") as Timestamp | null | undefined;
  const prev = event.data?.before?.get("nextPriceChangeAt") as Timestamp | null | undefined;
  if (next && next.toMillis() !== prev?.toMillis()) {
    const at = scheduleFor(next.toMillis());
    if (at) {
      await enqueueSafely(
        PRICE_TASK,
        { listingId: event.params.id },
        { id: taskId("price", event.params.id, next.toMillis()), scheduleTime: at },
      );
    }
  }
});

/** Only when a row runs out or comes back (offers carry in stock / out of stock). */
export const onInventoryWritten = onDocumentWritten("inventory/{id}", async (event) => {
  const had = ((event.data?.before?.get("quantity") as number | undefined) ?? 0) > 0;
  const has = ((event.data?.after?.get("quantity") as number | undefined) ?? 0) > 0;
  const id = productIdOf(event);
  if (id && had !== has) await rebuildProductOffers(id, new Date(), { trigger: "inventory" });
});

/** Raw fields whose change (with an unchanged rank key) queues the nightly re-rank. */
const RERANK_FIELDS = ["rating", "stats"];

/**
 * What a seller-doc change means for offers: "rebuild" (the rank key
 * moved: D1), "queue" (rating / stats moved within the rounding: the
 * nightly re-rank applies them) or "none". Zyppi's own doc only rebuilds
 * on its name or status (its rating / stats move with every order).
 */
export function sellerChangeAction(
  sellerId: string,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  cfg: MarketplaceConfig,
): "rebuild" | "queue" | "none" {
  const b = before ?? {};
  const a = after ?? {};
  if (sellerId === ZYPPI_SELLER_ID) {
    return ["status", "shopName"].every((f) => stable(b[f]) === stable(a[f])) ? "none" : "rebuild";
  }
  if (sellerRankKey(readSellerLite(before), cfg) !== sellerRankKey(readSellerLite(after), cfg)) return "rebuild";
  if (after && RERANK_FIELDS.some((f) => stable(b[f]) !== stable(a[f]))) return "queue";
  return "none";
}

export const onSellerWritten = onDocumentWritten({ document: `${SELLERS}/{sellerId}`, timeoutSeconds: 540 }, async (event) =>
  handleSellerWrite(event.params.sellerId, event.data?.before?.data(), event.data?.after?.data()),
);

/** onSellerWritten's work: the public profile, then offers (sellerChangeAction). */
export async function handleSellerWrite(
  sellerId: string,
  beforeDoc: Record<string, unknown> | undefined,
  afterDoc: Record<string, unknown> | undefined,
): Promise<"rebuild" | "queue" | "none"> {
  // The public profile customers open from "Sold by".
  const profile = publicSellerProfile(afterDoc);
  const before = publicSellerProfile(beforeDoc);
  if (stable(profile) !== stable(before)) {
    const ref = db.collection(SELLER_PROFILES).doc(sellerId);
    await (profile ? ref.set({ ...profile, updatedAt: FieldValue.serverTimestamp() }) : ref.delete());
  }
  const cfg = await marketplaceConfigCache.get();
  const action = sellerChangeAction(sellerId, beforeDoc, afterDoc, cfg);
  if (action === "rebuild") await rebuildSellerProducts(sellerId, "seller");
  else if (action === "queue") await queueSellerRerank(sellerId);
  return action;
}

const STORE_FIELDS = ["isActive", "sellerId", "serviceAreaId"];

export const onStoreWritten = onDocumentWritten({ document: "stores/{storeId}", timeoutSeconds: 540 }, async (event) => {
  await handleStoreWrite(event.data?.before?.data(), event.data?.after?.data());
});

/** onStoreWritten's work. Returns whether it rebuilt anything. */
export async function handleStoreWrite(
  beforeDoc: Record<string, unknown> | undefined,
  afterDoc: Record<string, unknown> | undefined,
): Promise<boolean> {
  const b = beforeDoc ?? {};
  const a = afterDoc ?? {};
  if (STORE_FIELDS.every((f) => stable(b[f]) === stable(a[f]))) return false;
  // Other instances drop their cached stores at their next rebuild (QA D-1).
  await bumpOffersContextVersion();
  const sellerId = (a.sellerId ?? b.sellerId) as string | undefined;
  // A seller's shop only affects that seller's offers; a Zyppi store, every
  // product. Both read the stores fresh (never the cached context).
  if (sellerId && sellerId !== ZYPPI_SELLER_ID) await rebuildSellerProducts(sellerId, "store");
  else await rebuildAllOffers(new Date(), "store");
  return true;
}

const PRICE_TASK = "applyListingPriceChange";

/**
 * A listing's special discount starts or ends now: touch it (the listing
 * trigger rebuilds the offer and queues the next change). Does nothing
 * if it isn't due (an older task, a discount edited since).
 */
export async function applyPriceChange(listingId: string, now = new Date()): Promise<boolean> {
  const ref = db.collection(LISTINGS).doc(listingId);
  return db.runTransaction(async (tx) => {
    const d = await tx.get(ref);
    const at = d.get("nextPriceChangeAt") as Timestamp | null | undefined;
    if (!d.exists || !at || at.toMillis() > now.getTime() + 5_000) return false;
    const next = nextPriceChangeAt(readListing(d.id, d.data()!).specialDiscount, now);
    tx.update(ref, {
      nextPriceChangeAt: next ? Timestamp.fromDate(next) : null,
      priceRefreshedAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
}

/** Queued by onListingWritten for the moment a discount starts or ends. */
export const applyListingPriceChange = onTaskDispatched<{ listingId: string }>(
  { retryConfig: { maxAttempts: 5, minBackoffSeconds: 30 }, rateLimits: { maxConcurrentDispatches: 10 } },
  async (req) => {
    const id = req.data?.listingId;
    if (typeof id === "string" && id && !id.includes("/")) await applyPriceChange(id);
  },
);

/**
 * Hourly safety net, not the timer (applyListingPriceChange is): listings
 * whose task never ran, and changes more than 30 days ahead that are now
 * inside the Cloud Tasks window.
 */
export const refreshTimedOffers = onSchedule(
  { schedule: "every 60 minutes", timeZone: "Asia/Kolkata" },
  async () => {
    const due = await db
      .collection(LISTINGS)
      .where("nextPriceChangeAt", "<=", Timestamp.fromMillis(Date.now() - 5 * 60_000))
      .limit(500)
      .get();
    for (const d of due.docs) await applyPriceChange(d.id);
    const soon = await db
      .collection(LISTINGS)
      .where("nextPriceChangeAt", ">", Timestamp.now())
      .where("nextPriceChangeAt", "<=", Timestamp.fromMillis(Date.now() + MAX_TASK_AHEAD_MS))
      .limit(500)
      .get();
    // Re-queueing is harmless: the id is fixed per listing and change time.
    for (const d of soon.docs) {
      const at = (d.get("nextPriceChangeAt") as Timestamp).toMillis();
      if (at > Date.now() + MAX_TASK_AHEAD_MS - 2 * 3_600_000) {
        await enqueueSafely(PRICE_TASK, { listingId: d.id }, { id: taskId("price", d.id, at), scheduleTime: new Date(at) });
      }
    }
  },
);
