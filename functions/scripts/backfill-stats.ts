/**
 * Rebuilds stats/daily/days/* and stats/areas/days/* from every order, with
 * the same counting as the onOrderWritten trigger (src/stats/model.ts):
 * payout / margin from orders/{id}/private/ops where it exists (Batch 3
 * R2, QA D4). Logic: scripts/backfill_stats_lib.ts.
 *
 * --project is required. Dry run by default.
 *   --diff   compare with the stored stats docs and ops statsCounted; no writes.
 *   --write  replace the stats docs and reset each ops doc's statsCounted.
 *
 * Run --diff first and --write only if it differs (decision R2-D6). Never
 * --write with functions older than Batch 3 R2 deployed: they'd count
 * payout from fields R2 no longer writes. Run it at a quiet time: an order
 * written while it runs may be counted twice or not at all (run again).
 *
 *   npm --prefix functions run backfill-stats -- --project <id>
 *   npm --prefix functions run backfill-stats -- --project <id> --diff
 *   npm --prefix functions run backfill-stats -- --project <id> --write
 */
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { backfillExitCode, backfillStats, backfillSummary, parseBackfillArgs } from "./backfill_stats_lib";

const args = parseBackfillArgs(process.argv.slice(2));
initializeApp({ projectId: args.projectId });

(async () => {
  const r = await backfillStats(getFirestore(), args.mode, { log: (l) => console.log(l) });
  console.log(backfillSummary(args, r));
  process.exitCode = backfillExitCode(args.mode, r);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
