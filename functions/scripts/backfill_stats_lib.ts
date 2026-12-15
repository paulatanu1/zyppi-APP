/**
 * backfill-stats logic (scripts/backfill-stats.ts), driven by the emulator
 * tests. Rebuilds stats/daily/days/* and stats/areas/days/* from every
 * order with the trigger's counting (src/stats/model.ts rebuild): payout /
 * margin from orders/{id}/private/ops where it exists (Batch 3 R2, QA D4),
 * else from the order's own fields.
 *
 * Modes:
 *   dry   (default) counts only.
 *   diff  compares the rebuild with the stats docs and each ops doc's
 *         statsCounted; writes nothing. "Clean" = nothing differs.
 *   write replaces the stats docs and resets each ops doc's statsCounted
 *         to what the rebuild counted for it (with its home), so the
 *         trigger's next step starts from the rebuilt numbers. An ops doc
 *         changed while the run read it is skipped (`conflicts`; run again).
 *
 * Orders are read a page at a time (by document id) with their ops docs
 * (getAll), so no single read is unbounded; the rebuild itself is in
 * memory (a few thousand orders is fine).
 */
import { FieldPath, FieldValue, type DocumentSnapshot, type Firestore, type WriteBatch } from "firebase-admin/firestore";
import { OPS_DOC, ORDER_PRIVATE, type OpsData } from "../src/orders/ops_model";
import { AREAS, DAILY, DAYS, STATS, type StatsDelta, type Tree, opsStatsCounted, rebuild, storedHome } from "../src/stats/model";

export type BackfillMode = "dry" | "diff" | "write";

export interface BackfillArgs {
  projectId: string;
  mode: BackfillMode;
}

/** --project is required (no env fallback); --diff and --write can't be combined. */
export function parseBackfillArgs(argv: string[]): BackfillArgs {
  const i = argv.indexOf("--project");
  const projectId = i > -1 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
  if (!projectId) throw new Error("--project <projectId> is required");
  const diff = argv.includes("--diff");
  const write = argv.includes("--write");
  if (diff && write) throw new Error("use --diff or --write, not both");
  return { projectId, mode: write ? "write" : diff ? "diff" : "dry" };
}

export interface BackfillResult {
  orders: number;
  /** Orders with an ops doc (payout / margin counted from it). */
  withOps: number;
  statsDocs: number;
  existingDocs: number;
  /** diff: stats doc paths whose counts differ (or that only one side has). */
  docDiffs: { path: string; leaves: string[] }[];
  /** diff / write: ops docs whose statsCounted differs from the rebuild. */
  countedDiffs: string[];
  /** write: stats docs written / deleted, ops statsCounted reset, ops docs changed meanwhile. */
  written: number;
  deleted: number;
  countedReset: number;
  conflicts: number;
}

const SKIP = new Set(["date", "areaId", "names", "updatedAt"]);

/** Numeric leaves as "a.b.c" → value, zeros left out. */
export function flatCounts(t: Record<string, unknown>, prefix = "", out = new Map<string, number>()): Map<string, number> {
  for (const [k, v] of Object.entries(t)) {
    if (!prefix && SKIP.has(k)) continue;
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "number") {
      if (v !== 0) out.set(path, v);
    } else if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as { toMillis?: unknown }).toMillis !== "function") {
      flatCounts(v as Record<string, unknown>, path, out);
    }
  }
  return out;
}

/** Leaves that differ between a rebuilt doc and a stored one. */
export function leafDiff(rebuilt: Tree | undefined, stored: Record<string, unknown> | undefined): string[] {
  const a = flatCounts((rebuilt ?? {}) as Record<string, unknown>);
  const b = flatCounts(stored ?? {});
  const keys = new Set([...a.keys(), ...b.keys()]);
  return [...keys].filter((k) => (a.get(k) ?? 0) !== (b.get(k) ?? 0)).sort();
}

function countedDiffers(stored: unknown, want: ReturnType<typeof opsStatsCounted>): boolean {
  const s = (stored && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
  if ((s.payoutPaise ?? 0) !== want.payoutPaise || (s.marginPaise ?? 0) !== want.marginPaise) return true;
  const h = storedHome(s.home);
  // A missing home means "the current one": only a different stored home differs.
  return !!h && !!want.home && (h.day !== want.home.day || h.areaId !== want.home.areaId);
}

export async function backfillStats(
  db: Firestore,
  mode: BackfillMode,
  opts: { pageSize?: number; log?: (line: string) => void } = {},
): Promise<BackfillResult> {
  const size = opts.pageSize ?? 300;
  const orders = new Map<string, Record<string, unknown>>();
  const opsSnaps = new Map<string, DocumentSnapshot>();
  let cursor: string | null = null;
  for (;;) {
    let q = db.collection("orders").orderBy(FieldPath.documentId()).limit(size);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    if (page.empty) break;
    const ops = await db.getAll(...page.docs.map((d) => db.doc(`orders/${d.id}/${ORDER_PRIVATE}/${OPS_DOC}`)));
    page.docs.forEach((d, n) => {
      orders.set(d.id, d.data());
      if (ops[n].exists) opsSnaps.set(d.id, ops[n]);
    });
    cursor = page.docs[page.size - 1].id;
    opts.log?.(`… ${orders.size} orders read, last id ${cursor}`);
    if (page.size < size) break;
  }
  const opsById = new Map<string, OpsData>([...opsSnaps].map(([id, s]) => [id, s.data()]));
  const docs = rebuild(orders, opsById);

  const old = [
    ...(await db.collection(STATS).doc(DAILY).collection(DAYS).listDocuments()),
    ...(await db.collection(STATS).doc(AREAS).collection(DAYS).listDocuments()),
  ];
  const result: BackfillResult = {
    orders: orders.size,
    withOps: opsSnaps.size,
    statsDocs: docs.size,
    existingDocs: old.length,
    docDiffs: [],
    countedDiffs: [],
    written: 0,
    deleted: 0,
    countedReset: 0,
    conflicts: 0,
  };

  const wantCounted = new Map([...opsSnaps].map(([id, s]) => [id, opsStatsCounted(orders.get(id), s.data())]));
  for (const [id, s] of opsSnaps) {
    if (countedDiffers(s.get("statsCounted"), wantCounted.get(id)!)) result.countedDiffs.push(id);
  }

  if (mode === "diff") {
    const byPath = new Map<string, StatsDelta>([...docs.values()].map((d) => [`${STATS}/${d.path}`, d]));
    const stored = new Map<string, Record<string, unknown>>();
    for (let n = 0; n < old.length; n += 300) {
      const snaps = await db.getAll(...old.slice(n, n + 300));
      for (const s of snaps) if (s.exists) stored.set(s.ref.path, s.data()!);
    }
    for (const path of new Set([...byPath.keys(), ...stored.keys()])) {
      const leaves = leafDiff(byPath.get(path)?.counts, stored.get(path));
      if (leaves.length) result.docDiffs.push({ path, leaves });
    }
    result.docDiffs.sort((a, b) => a.path.localeCompare(b.path));
    return result;
  }
  if (mode !== "write") return result;

  const keep = new Set([...docs.keys()].map((p) => `${STATS}/${p}`));
  const writes: ((b: WriteBatch) => void)[] = [
    ...old.filter((r) => !keep.has(r.path)).map((r) => (b: WriteBatch) => b.delete(r)),
    ...[...docs.values()].map((d) => (b: WriteBatch) =>
      b.set(db.doc(`${STATS}/${d.path}`), {
        ...d.counts,
        date: d.day,
        ...(d.areaId ? { areaId: d.areaId } : {}),
        ...(Object.keys(d.labels).length ? { names: d.labels } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      }),
    ),
  ];
  for (let n = 0; n < writes.length; n += 400) {
    const batch = db.batch();
    for (const w of writes.slice(n, n + 400)) w(batch);
    await batch.commit();
  }
  result.deleted = old.filter((r) => !keep.has(r.path)).length;
  result.written = docs.size;

  // statsCounted reset: one write per ops doc that differs, guarded by its
  // update time (the trigger may move it meanwhile: then run again).
  for (const id of result.countedDiffs) {
    const snap = opsSnaps.get(id)!;
    try {
      await snap.ref.update({ statsCounted: wantCounted.get(id) }, { lastUpdateTime: snap.updateTime! });
      result.countedReset += 1;
    } catch (e) {
      const code = (e as { code?: number | string }).code;
      if (code === 9 || code === "failed-precondition") result.conflicts += 1;
      else throw e;
    }
  }
  return result;
}

export function backfillSummary(args: BackfillArgs, r: BackfillResult): string {
  const lines = [
    `backfill-stats · project ${args.projectId} · ${args.mode === "write" ? "WRITTEN" : args.mode === "diff" ? "diff (no writes)" : "dry run (add --diff to compare, --write to save)"}`,
    `${r.orders} orders (${r.withOps} with ops) → ${r.statsDocs} stats docs; ${r.existingDocs} existing docs.`,
  ];
  if (args.mode === "diff") {
    lines.push(
      r.docDiffs.length || r.countedDiffs.length
        ? `DIFFERS: ${r.docDiffs.length} stats docs, ${r.countedDiffs.length} ops statsCounted.`
        : "CLEAN: the stats docs and every ops statsCounted match the rebuild.",
    );
    for (const d of r.docDiffs.slice(0, 50)) lines.push(`  ${d.path}: ${d.leaves.slice(0, 10).join(", ")}${d.leaves.length > 10 ? " …" : ""}`);
    if (r.countedDiffs.length) lines.push(`  statsCounted differs: ${r.countedDiffs.slice(0, 50).join(", ")}${r.countedDiffs.length > 50 ? " …" : ""}`);
  }
  if (args.mode === "write") {
    lines.push(`Wrote ${r.written} docs, deleted ${r.deleted}; statsCounted reset ${r.countedReset}; conflicts ${r.conflicts}${r.conflicts ? " (run again)" : ""}.`);
  }
  return lines.join("\n");
}

/**
 * The CLI's exit code: 2 when --diff finds differences, 3 when --write
 * skipped docs that changed meanwhile (QA L2: run again, then --diff).
 */
export function backfillExitCode(mode: BackfillMode, r: { docDiffs: unknown[]; countedDiffs: unknown[]; conflicts: number }): number {
  if (mode === "diff" && (r.docDiffs.length || r.countedDiffs.length)) return 2;
  if (mode === "write" && r.conflicts > 0) return 3;
  return 0;
}
