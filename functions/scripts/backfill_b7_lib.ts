/**
 * Batch 7 (cost) backfills, shared by scripts/backfill-b7-presence.ts and
 * scripts/backfill-b7-rider-totals.ts and driven by the emulator tests.
 *
 * - presence: riders/{uid}.presence.{activeOrderId, offerOrderId,
 *   activeReturnId, offerReturnId} written as null where missing, so the
 *   dispatch free-rider query (`== null`, B7-2) finds the rider. Never
 *   overwrites a value that is there.
 * - rider totals: riders/{uid}/days/{day}, weeks/{monday}, months/{yyyy-mm}
 *   `deliveries` / `earnedPaise` (B7-7) recomputed from the earnings
 *   ledger, from the Monday on or before the earlier of the month's first
 *   day and 8 days ago (so the weekly and daily incentives settled next
 *   still count every delivery). A month that starts before that window
 *   isn't written (it would be partial).
 *
 * Dry run unless `apply`. Pages of `pageSize` (200) riders by document id,
 * resumable with `startAfter` (the last id a run printed). Each rider is
 * one transaction (re-read inside it), so a doc changed meanwhile is never
 * clobbered. Idempotent: a second run finds nothing to do.
 */
import { FieldPath, type Firestore, type QueryDocumentSnapshot } from "firebase-admin/firestore";
// Pure module only: importing src/shared/firebase would initialise the
// default app before the script picks its --project.
import { FREE_PRESENCE_FIELDS, RIDER_DAYS, RIDER_MONTHS, RIDER_WEEKS, istDayAndWeek } from "../src/dispatch/model";

export interface B7Options {
  apply: boolean;
  startAfter?: string | null;
  pageSize?: number;
  log?: (line: string) => void;
}

export interface B7Counts {
  scanned: number;
  /** Riders written (or, in a dry run, that would be). */
  changed: number;
  unchanged: number;
  /** Summary docs (days / weeks / months) written; presence fields filled. */
  docs: number;
  lastId: string | null;
}

const zero = (): B7Counts => ({ scanned: 0, changed: 0, unchanged: 0, docs: 0, lastId: null });

async function eachRider(
  db: Firestore,
  opts: B7Options,
  counts: B7Counts,
  work: (rider: QueryDocumentSnapshot) => Promise<number>,
): Promise<void> {
  let cursor = opts.startAfter ?? null;
  for (;;) {
    let q = db.collection("riders").orderBy(FieldPath.documentId()).limit(opts.pageSize ?? 200);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    for (const rider of page.docs) {
      counts.scanned += 1;
      const n = await work(rider);
      if (n > 0) {
        counts.changed += 1;
        counts.docs += n;
      } else counts.unchanged += 1;
      counts.lastId = rider.id;
    }
    if (page.docs.length) opts.log?.(`… ${counts.scanned} riders, last id ${counts.lastId}`);
    if (page.size < (opts.pageSize ?? 200)) break;
    cursor = page.docs[page.docs.length - 1].id;
  }
}

// ------------------------------------------------------------------ presence

/** The free-rider fields a rider doc lacks. */
export function missingPresenceNulls(data: Record<string, unknown> | undefined): string[] {
  const p = (data?.presence ?? {}) as Record<string, unknown>;
  return FREE_PRESENCE_FIELDS.filter((f) => !(f in p) || p[f] === undefined);
}

export async function backfillPresence(db: Firestore, opts: B7Options): Promise<B7Counts> {
  const counts = zero();
  await eachRider(db, opts, counts, async (rider) => {
    if (rider.get("status") === "deleted" || !missingPresenceNulls(rider.data()).length) return 0;
    if (!opts.apply) return missingPresenceNulls(rider.data()).length;
    return db.runTransaction(async (tx) => {
      const fresh = await tx.get(rider.ref);
      const missing = missingPresenceNulls(fresh.data());
      if (!fresh.exists || !missing.length) return 0;
      tx.update(rider.ref, Object.fromEntries(missing.map((f) => [`presence.${f}`, null])));
      return missing.length;
    });
  });
  return counts;
}

// -------------------------------------------------------------- rider totals

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The days the totals backfill rebuilds, Monday-aligned (see the top). */
export function totalsWindow(now: Date): { from: string; to: string; days: string[]; weeks: string[]; months: string[] } {
  const { day: today } = istDayAndWeek(now);
  const monthStart = `${today.slice(0, 7)}-01`;
  const earliest = [monthStart, addDays(today, -8)].sort()[0];
  const from = addDays(earliest, -((new Date(`${earliest}T00:00:00Z`).getUTCDay() + 6) % 7)); // its Monday
  const days: string[] = [];
  for (let d = from; d <= today; d = addDays(d, 1)) days.push(d);
  const weeks = days.filter((_, i) => i % 7 === 0);
  const months = [...new Set(days.map((d) => d.slice(0, 7)))].filter((m) => `${m}-01` >= from);
  return { from, to: today, days, weeks, months };
}

interface Totals {
  deliveries: number;
  earnedPaise: number;
}

/** Ledger rows → totals per day, week and month (addRiderTotals' rules). */
export function totalsFromLedger(rows: { type?: unknown; amountPaise?: unknown; day?: unknown; week?: unknown }[]) {
  const days = new Map<string, Totals>();
  const weeks = new Map<string, Totals>();
  const months = new Map<string, Totals>();
  const add = (m: Map<string, Totals>, k: string, amount: number, delivery: number) => {
    const t = m.get(k) ?? { deliveries: 0, earnedPaise: 0 };
    t.earnedPaise += amount;
    t.deliveries += delivery;
    m.set(k, t);
  };
  for (const r of rows) {
    if (typeof r.day !== "string") continue;
    const amount = typeof r.amountPaise === "number" && Number.isFinite(r.amountPaise) ? r.amountPaise : 0;
    const delivery = r.type === "order" ? 1 : 0;
    const week = typeof r.week === "string" ? r.week : istDayAndWeek(new Date(`${r.day}T06:00:00Z`)).week;
    add(days, r.day, amount, delivery);
    add(weeks, week, amount, delivery);
    add(months, r.day.slice(0, 7), amount, delivery);
  }
  return { days, weeks, months };
}

const num = (v: unknown) => (typeof v === "number" ? v : 0);

export async function backfillRiderTotals(db: Firestore, opts: B7Options & { now?: Date }): Promise<B7Counts> {
  const w = totalsWindow(opts.now ?? new Date());
  opts.log?.(`window ${w.from} … ${w.to}; months written: ${w.months.join(", ") || "-"}`);
  const counts = zero();
  await eachRider(db, opts, counts, async (rider) => {
    const run = async (tx?: FirebaseFirestore.Transaction) => {
      const ledgerQ = rider.ref.collection("earnings").where("day", ">=", w.from);
      const refs = [
        ...w.days.map((d) => ({ ref: rider.ref.collection(RIDER_DAYS).doc(d), kind: "days" as const, key: d })),
        ...w.weeks.map((k) => ({ ref: rider.ref.collection(RIDER_WEEKS).doc(k), kind: "weeks" as const, key: k })),
        ...w.months.map((k) => ({ ref: rider.ref.collection(RIDER_MONTHS).doc(k), kind: "months" as const, key: k })),
      ];
      const ledger = tx ? await tx.get(ledgerQ) : await ledgerQ.get();
      const snaps = tx ? await tx.getAll(...refs.map((r) => r.ref)) : await db.getAll(...refs.map((r) => r.ref));
      const want = totalsFromLedger(ledger.docs.map((d) => d.data()));
      let n = 0;
      refs.forEach((r, i) => {
        const t = want[r.kind].get(r.key) ?? { deliveries: 0, earnedPaise: 0 };
        const have = snaps[i];
        if (num(have.get("deliveries")) === t.deliveries && num(have.get("earnedPaise")) === t.earnedPaise) return;
        // Nothing earned and no doc: leave it absent.
        if (!have.exists && t.deliveries === 0 && t.earnedPaise === 0) return;
        n += 1;
        const label = r.kind === "days" ? { day: r.key, week: istDayAndWeek(new Date(`${r.key}T06:00:00Z`)).week } : r.kind === "weeks" ? { week: r.key } : { month: r.key };
        tx?.set(r.ref, { ...label, deliveries: t.deliveries, earnedPaise: t.earnedPaise }, { merge: true });
      });
      return n;
    };
    return opts.apply ? db.runTransaction((tx) => run(tx)) : run();
  });
  return counts;
}

// ----------------------------------------------------------------------- CLI

export interface B7CliArgs {
  projectId: string;
  apply: boolean;
  startAfter: string | null;
}

export function parseB7Args(argv: string[]): B7CliArgs {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i > -1 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
  };
  const projectId = value("--project");
  if (!projectId) throw new Error("--project <projectId> is required");
  return { projectId, apply: argv.includes("--apply"), startAfter: value("--startAfter") };
}

export function b7Summary(what: string, args: B7CliArgs, c: B7Counts): string {
  return [
    `${what} · project ${args.projectId} · ${args.apply ? "APPLIED" : "dry run (add --apply to write)"}`,
    `scanned ${c.scanned}; changed ${c.changed} (${c.docs} fields/docs); unchanged ${c.unchanged}`,
    `last id ${c.lastId ?? "-"} (resume with --startAfter ${c.lastId ?? "<id>"})`,
  ].join("\n");
}
