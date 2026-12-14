/**
 * Batch 7 (B7-7 / B7-9): recomputes riders/{uid}/days/{day},
 * weeks/{monday} and months/{yyyy-mm} `deliveries` / `earnedPaise` from the
 * earnings ledger for the current month (Monday-aligned, and at least the
 * last 8 days, which the next incentive settlement reads). Sets absolute
 * values in one transaction per rider, so it is idempotent and safe to run
 * while riders are being paid. Dry run unless --apply. --project is required.
 * Logic and counts: scripts/backfill_b7_lib.ts (backfillRiderTotals).
 *
 * Order: deploy the functions that add the totals (addRiderTotals) first,
 * then run this with --apply, and only then rely on the totals (the rider
 * APK's Pocket, settleIncentives). Run it again after the deploy if in
 * doubt: a second run changes nothing.
 *
 *   npx tsx scripts/backfill-b7-rider-totals.ts --project <id>            # dry run
 *   npx tsx scripts/backfill-b7-rider-totals.ts --project <id> --apply
 *   Resume a stopped run with --startAfter <last id printed>.
 */
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { b7Summary, backfillRiderTotals, parseB7Args } from "./backfill_b7_lib";

const args = parseB7Args(process.argv.slice(2));
initializeApp({ projectId: args.projectId });

(async () => {
  const counts = await backfillRiderTotals(getFirestore(), { ...args, log: (l) => console.log(l) });
  console.log(b7Summary("riders/{uid}/days|weeks|months totals", args, counts));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
