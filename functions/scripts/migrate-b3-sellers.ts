/**
 * Batch 3 (audit M-4, N1): sellers/{id}/private/owner {pan, aadhaarLast4,
 * email, docs} for every seller, then (Phase B) those fields off the main
 * doc and its payout.upiId masked. Dry run unless --apply. --project is
 * required. Logic and counts: scripts/migrate_b3_lib.ts.
 *
 *   Phase A — after the rules and functions R1 are deployed:
 *     npx tsx scripts/migrate-b3-sellers.ts --project <id>            # dry run
 *     npx tsx scripts/migrate-b3-sellers.ts --project <id> --apply
 *   Phase B — only after the seller app release that reads the private
 *   docs has been out ≥ 14 days (old builds prefill from the main doc):
 *     npx tsx scripts/migrate-b3-sellers.ts --project <id> --scrub
 *     npx tsx scripts/migrate-b3-sellers.ts --project <id> --scrub --apply
 *   Resume a stopped run with --startAfter <last id printed>.
 */
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { migrateSellers, parseCliArgs, summary } from "./migrate_b3_lib";

const args = parseCliArgs(process.argv.slice(2));
initializeApp({ projectId: args.projectId });

(async () => {
  const counts = await migrateSellers(getFirestore(), { ...args, log: (l) => console.log(l) });
  console.log(summary("sellers/{id}/private/owner", args, counts));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
