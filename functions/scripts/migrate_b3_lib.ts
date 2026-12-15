/**
 * Batch 3 (PII schema move) migrations, shared by scripts/migrate-b3-orders.ts
 * and scripts/migrate-b3-sellers.ts and driven by the emulator tests.
 *
 * Phase A (default): creates the private doc where it's missing (or fills
 * the fields it lacks) from the old fields. Never removes anything.
 * Phase B (scrub): removes the old fields, but only where the private doc
 * exists and holds everything being removed.
 *
 * Dry run unless `apply`. Pages of `pageSize` (200) docs by document id,
 * resumable with `startAfter` (the last id a run printed). Idempotent: a
 * second run finds nothing to do. Writes carry a precondition on the doc's
 * update time, so a doc changed while the page ran is skipped (`conflicts`;
 * run again). Orders Phase A instead runs one transaction per order and
 * builds ops from the order as read in it. Skipped and conflicting doc ids
 * are listed in the counts and the summary (for manual review).
 */
import { FieldPath, FieldValue, type Firestore, type DocumentSnapshot, type Precondition } from "firebase-admin/firestore";
import {
  OPS_DOC,
  ORDER_PRIVATE,
  buildOrderOps,
  legacyStatsCounted,
  missingOpsFields,
  opsComplete,
  opsLineConflicts,
  opsLineKey,
} from "../src/orders/ops_model";
import { maskUpi } from "../src/riders/model";

export interface MigrateOptions {
  apply: boolean;
  scrub: boolean;
  startAfter?: string | null;
  pageSize?: number;
  log?: (line: string) => void;
  /** Tests only: runs between the page read and a doc's write (to change the doc meanwhile). */
  beforeWrite?: (id: string) => Promise<void>;
}

export interface MigrateCounts {
  scanned: number;
  /** Phase A: private doc created. */
  created: number;
  /** Phase A: private doc existed, missing fields filled. */
  filled: number;
  /** Phase B: old fields removed. */
  scrubbed: number;
  /** Nothing to do (Phase A: private doc complete; Phase B: no old fields left). */
  unchanged: number;
  /** Phase B: left alone because the private doc is missing or lacks what would be removed. */
  skippedNoPrivate: number;
  /**
   * Orders Phase B (QA D7): left alone because two of its lines share an
   * ops line key with different per-unit payout / margin (ops holds only
   * one of them, so scrubbing would lose the other).
   */
  skippedDuplicateLine: number;
  /** Changed while the page ran (precondition failed): run again. */
  conflicts: number;
  /** Ids behind skippedNoPrivate, skippedDuplicateLine and conflicts. */
  skippedIds: string[];
  duplicateLineIds: string[];
  conflictIds: string[];
  /** Last doc id seen (pass as startAfter to resume). */
  lastId: string | null;
}

const zero = (): MigrateCounts => ({
  scanned: 0,
  created: 0,
  filled: 0,
  scrubbed: 0,
  unchanged: 0,
  skippedNoPrivate: 0,
  skippedDuplicateLine: 0,
  conflicts: 0,
  skippedIds: [],
  duplicateLineIds: [],
  conflictIds: [],
  lastId: null,
});

type Outcome = "created" | "filled" | "scrubbed" | "unchanged" | "skippedNoPrivate" | "skippedDuplicateLine" | "conflicts";

/** Changes made (or, in a dry run, that would be made). */
export const changesOf = (c: MigrateCounts) => c.created + c.filled + c.scrubbed;

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const blank = (v: unknown) => v == null || (typeof v === "string" && v.trim() === "");

type Work = (snap: DocumentSnapshot, priv: DocumentSnapshot) => Promise<Outcome>;

async function eachPage(
  db: Firestore,
  collection: string,
  privatePath: (id: string) => string,
  opts: MigrateOptions,
  work: Work,
): Promise<MigrateCounts> {
  const counts = zero();
  const size = opts.pageSize ?? 200;
  let cursor = opts.startAfter ?? null;
  for (;;) {
    let q = db.collection(collection).orderBy(FieldPath.documentId()).limit(size);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    if (page.empty) break;
    const privs = await db.getAll(...page.docs.map((d) => db.doc(privatePath(d.id))));
    const results = await Promise.all(page.docs.map((d, i) => work(d, privs[i])));
    results.forEach((r, n) => {
      counts[r] += 1;
      const id = page.docs[n].id;
      if (r === "skippedNoPrivate") counts.skippedIds.push(id);
      else if (r === "skippedDuplicateLine") counts.duplicateLineIds.push(id);
      else if (r === "conflicts") counts.conflictIds.push(id);
    });
    counts.scanned += page.size;
    cursor = page.docs[page.size - 1].id;
    counts.lastId = cursor;
    opts.log?.(`… ${counts.scanned} scanned, last id ${cursor}`);
    if (page.size < size) break;
  }
  return counts;
}

/** Runs a write; a failed precondition (changed meanwhile) or an existing doc counts as a conflict. */
async function guarded(write: () => Promise<unknown>, outcome: Outcome): Promise<Outcome> {
  try {
    await write();
    return outcome;
  } catch (e) {
    const code = (e as { code?: number | string }).code;
    // 6 ALREADY_EXISTS, 9 FAILED_PRECONDITION (gRPC codes).
    if (code === 6 || code === 9 || code === "already-exists" || code === "failed-precondition") return "conflicts";
    throw e;
  }
}

const sameAsRead = (snap: DocumentSnapshot): Precondition => ({ lastUpdateTime: snap.updateTime! });

// ------------------------------------------------------------------ orders

/**
 * orders/{id}/private/ops (functions/src/orders/ops_model.ts).
 * Phase A builds it from the order's old fields; `statsCounted` starts at
 * what stats/* counted under the old counting (legacyStatsCounted).
 * Phase B removes items[].payoutPaise / marginPaise, sellerTotals,
 * payoutTotalPaise, marginTotalPaise and pickups.{id}.address / lat / lng /
 * phone. Run Phase B only after the functions stop writing them (R2).
 * An order whose lines share an ops line key with different amounts is
 * skipped (`skippedDuplicateLine`, QA D7).
 */
export function migrateOrders(db: Firestore, opts: MigrateOptions): Promise<MigrateCounts> {
  const privatePath = (id: string) => `orders/${id}/${ORDER_PRIVATE}/${OPS_DOC}`;
  return eachPage(db, "orders", privatePath, opts, async (order, ops) => {
    const d = order.data() ?? {};
    if (!opts.scrub) {
      if (!opts.apply) {
        if (!ops.exists) return "created";
        return missingOpsFields(ops.data()).length ? "filled" : "unchanged";
      }
      if (ops.exists && !missingOpsFields(ops.data()).length) return "unchanged";
      await opts.beforeWrite?.(order.id);
      // One transaction per order (QA D1): the ops doc is built from the
      // order as read here, so a partial cancel (or any order write) that
      // lands after the page read can't leave ops with stale lines or
      // totals; a write racing this transaction makes it retry.
      return db.runTransaction(async (tx) => {
        const [o, p] = await tx.getAll(order.ref, ops.ref);
        if (!o.exists) return "unchanged" as const;
        const now = o.data() ?? {};
        const built = buildOrderOps(now, legacyStatsCounted(now));
        if (!p.exists) {
          tx.create(p.ref, { ...built, migratedAt: FieldValue.serverTimestamp() });
          return "created" as const;
        }
        const missing = missingOpsFields(p.data());
        if (!missing.length) return "unchanged" as const;
        const fill: Record<string, unknown> = { migratedAt: FieldValue.serverTimestamp() };
        for (const k of missing) fill[k] = built[k];
        tx.update(p.ref, fill);
        return "filled" as const;
      });
    }

    // Phase B: only what ops already holds.
    const o = ops.data();
    if (!ops.exists || !opsComplete(o)) return "skippedNoPrivate";
    const lines = (o!.lines ?? {}) as Record<string, unknown>;
    const stops = (o!.stops ?? {}) as Record<string, unknown>;
    const items = Array.isArray(d.items) ? (d.items as Record<string, unknown>[]) : [];
    const pickups = isMap(d.pickups) ? d.pickups : {};
    const itemHasMoney = (i: Record<string, unknown>) => "payoutPaise" in i || "marginPaise" in i;
    if (items.some((i) => itemHasMoney(i) && !isMap(lines[opsLineKey(i)]))) return "skippedNoPrivate";
    if (opsLineConflicts(items).length) return "skippedDuplicateLine";

    const updates: [FieldPath, unknown][] = [];
    for (const f of ["sellerTotals", "payoutTotalPaise", "marginTotalPaise"]) {
      if (f in d) updates.push([new FieldPath(f), FieldValue.delete()]);
    }
    if (items.some(itemHasMoney)) {
      updates.push([
        new FieldPath("items"),
        items.map((i) => {
          const { payoutPaise: _p, marginPaise: _m, ...rest } = i;
          return rest;
        }),
      ]);
    }
    for (const [id, raw] of Object.entries(pickups)) {
      const s = isMap(raw) ? raw : {};
      const present = ["address", "lat", "lng", "phone"].filter((k) => k in s);
      if (!present.length) continue;
      if (!isMap(stops[id])) return "skippedNoPrivate";
      for (const k of present) updates.push([new FieldPath("pickups", id, k), FieldValue.delete()]);
    }
    if (!updates.length) return "unchanged";
    if (!opts.apply) return "scrubbed";
    await opts.beforeWrite?.(order.id);
    const [first, ...rest] = updates;
    return guarded(
      () => order.ref.update(first[0], first[1], ...rest.flatMap(([p, v]) => [p, v]), sameAsRead(order)),
      "scrubbed",
    );
  });
}

// ------------------------------------------------------------------ sellers

export const SELLER_OWNER_FIELDS = ["pan", "aadhaarLast4", "email", "docs"] as const;

/**
 * sellers/{id}/private/owner {pan, aadhaarLast4, email, docs}.
 * Phase A copies them from the main doc (fills only what the private doc
 * lacks: a newer value there wins). Phase B removes them from the main doc
 * where private/owner holds each one, and masks payout.upiId (audit N1:
 * upiId → null, upiMasked) where private/payout exists. Run Phase B only
 * after the seller app that reads the private docs has been out ≥ 14 days.
 */
export function migrateSellers(db: Firestore, opts: MigrateOptions): Promise<MigrateCounts> {
  const privatePath = (id: string) => `sellers/${id}/private/owner`;
  return eachPage(db, "sellers", privatePath, opts, async (seller, owner) => {
    const main = seller.data() ?? {};
    const mainDocs = isMap(main.docs) ? main.docs : {};
    if (!opts.scrub) {
      const fromMain = {
        pan: typeof main.pan === "string" ? main.pan : "",
        aadhaarLast4: typeof main.aadhaarLast4 === "string" ? main.aadhaarLast4 : "",
        email: typeof main.email === "string" ? main.email : "",
        docs: mainDocs,
      };
      if (!owner.exists) {
        if (!opts.apply) return "created";
        return guarded(() => owner.ref.create({ ...fromMain, migratedAt: FieldValue.serverTimestamp() }), "created");
      }
      const o = owner.data() ?? {};
      const fill: Record<string, unknown> = {};
      for (const k of ["pan", "aadhaarLast4", "email"] as const) {
        if (blank(o[k]) && !blank(fromMain[k])) fill[k] = fromMain[k];
        else if (!(k in o)) fill[k] = fromMain[k];
      }
      const ownerDocs = isMap(o.docs) ? o.docs : null;
      const missingDocs = Object.keys(mainDocs).filter((k) => !ownerDocs || !(k in ownerDocs));
      if (!ownerDocs) fill.docs = mainDocs;
      else for (const k of missingDocs) fill[`docs.${k}`] = mainDocs[k];
      if (!Object.keys(fill).length) return "unchanged";
      if (!opts.apply) return "filled";
      return guarded(() => owner.ref.update({ ...fill, migratedAt: FieldValue.serverTimestamp() }, sameAsRead(owner)), "filled");
    }

    // Phase B.
    if (!owner.exists) return "skippedNoPrivate";
    const o = owner.data() ?? {};
    const ownerDocs = isMap(o.docs) ? o.docs : {};
    for (const k of ["pan", "aadhaarLast4", "email"] as const) {
      if (!blank(main[k]) && blank(o[k])) return "skippedNoPrivate";
    }
    if (Object.keys(mainDocs).some((k) => !(k in ownerDocs))) return "skippedNoPrivate";
    const update: Record<string, unknown> = {};
    for (const k of SELLER_OWNER_FIELDS) if (k in main) update[k] = FieldValue.delete();
    const payout = isMap(main.payout) ? main.payout : null;
    if (payout && typeof payout.upiId === "string" && payout.upiId) {
      const priv = await db.doc(`sellers/${seller.id}/private/payout`).get();
      if (priv.exists) {
        update["payout.upiId"] = null;
        update["payout.upiMasked"] = maskUpi(payout.upiId);
      }
    }
    if (!Object.keys(update).length) return "unchanged";
    if (!opts.apply) return "scrubbed";
    return guarded(() => seller.ref.update(update, sameAsRead(seller)), "scrubbed");
  });
}

// ------------------------------------------------------------------ riders

/**
 * Riders (audit N1, Phase B only): riders/{uid}.payout.upiId → null plus
 * upiMasked, where riders/{uid}/private/payout holds the same UPI ID
 * (method "upi"). Otherwise the rider is skipped (`skippedNoPrivate`).
 * `scrub` is ignored: there is no Phase A for riders.
 */
export function migrateRiders(db: Firestore, opts: MigrateOptions): Promise<MigrateCounts> {
  const privatePath = (id: string) => `riders/${id}/private/payout`;
  return eachPage(db, "riders", privatePath, opts, async (rider, priv) => {
    const payout = rider.get("payout");
    const upiId = isMap(payout) && typeof payout.upiId === "string" ? payout.upiId : null;
    if (!upiId) return "unchanged";
    if (!priv.exists || priv.get("method") !== "upi" || priv.get("upiId") !== upiId) return "skippedNoPrivate";
    if (!opts.apply) return "scrubbed";
    await opts.beforeWrite?.(rider.id);
    return guarded(
      () => rider.ref.update({ "payout.upiId": null, "payout.upiMasked": maskUpi(upiId) }, sameAsRead(rider)),
      "scrubbed",
    );
  });
}

// ------------------------------------------------------------------ CLI

export interface CliArgs {
  projectId: string;
  apply: boolean;
  scrub: boolean;
  startAfter: string | null;
}

/** --project is required (no default project, no env fallback). */
export function parseCliArgs(argv: string[]): CliArgs {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i > -1 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
  };
  const projectId = value("--project");
  if (!projectId) throw new Error("--project <projectId> is required");
  return { projectId, apply: argv.includes("--apply"), scrub: argv.includes("--scrub"), startAfter: value("--startAfter") };
}

export function summary(what: string, args: CliArgs, c: MigrateCounts): string {
  const phase = what.startsWith("riders") ? "Phase B (mask UPI IDs)" : args.scrub ? "Phase B (scrub old fields)" : "Phase A (create private docs)";
  return [
    `${what} · ${phase} · project ${args.projectId} · ${args.apply ? "APPLIED" : "dry run (add --apply to write)"}`,
    `scanned ${c.scanned}; created ${c.created}; filled ${c.filled}; scrubbed ${c.scrubbed}; ` +
      `unchanged ${c.unchanged}; skipped (no private doc) ${c.skippedNoPrivate}; ` +
      `skipped (duplicate line, D7) ${c.skippedDuplicateLine}; conflicts ${c.conflicts}`,
    ...(c.skippedIds.length ? [`skipped ids (no private doc): ${c.skippedIds.join(", ")}`] : []),
    ...(c.duplicateLineIds.length ? [`skipped ids (duplicate line): ${c.duplicateLineIds.join(", ")}`] : []),
    ...(c.conflictIds.length ? [`conflict ids (run again): ${c.conflictIds.join(", ")}`] : []),
    `last id ${c.lastId ?? "-"} (resume with --startAfter ${c.lastId ?? "<id>"})`,
  ].join("\n");
}
