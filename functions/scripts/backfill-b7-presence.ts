/**
 * Batch 7 (B7-2): writes an explicit null for each of
 * riders/{uid}.presence.{activeOrderId, offerOrderId, activeReturnId,
 * offerReturnId} a rider doc lacks, so the dispatch free-rider query
 * (`== null`) can offer them work. Never overwrites a value; deleted
 * riders are skipped. One transaction per rider; idempotent.
 * Dry run unless --apply. --project is required.
 * Logic and counts: scripts/backfill_b7_lib.ts (backfillPresence).
 *
 * Order: deploy the riders index (firestore.indexes.json) and wait for
 * READY, run this with --apply, then deploy the functions.
 *
 *   npx tsx scripts/backfill-b7-presence.ts --project <id>            # dry run
 *   npx tsx scripts/backfill-b7-presence.ts --project <id> --apply
 *   Resume a stopped run with --startAfter <last id printed>.
 */
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { b7Summary, backfillPresence, parseB7Args } from "./backfill_b7_lib";

const args = parseB7Args(process.argv.slice(2));
initializeApp({ projectId: args.projectId });

(async () => {
  const counts = await backfillPresence(getFirestore(), { ...args, log: (l) => console.log(l) });
  console.log(b7Summary("riders/{uid}.presence nulls", args, counts));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
