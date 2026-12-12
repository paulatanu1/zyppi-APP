/**
 * Batch 3 (audit N1), riders: masks the full UPI ID on riders/{uid}.payout
 * (upiId → null, upiMasked "ra••••@okaxis") where riders/{uid}/private/payout
 * holds the same UPI ID. Riders who saved since functions R1 already have
 * the mask. Dry run unless --apply. --project is required.
 * Logic and counts: scripts/migrate_b3_lib.ts (migrateRiders).
 *
 *   npx tsx scripts/migrate-b3-riders.ts --project <id>            # dry run
 *   npx tsx scripts/migrate-b3-riders.ts --project <id> --apply
 *   Resume a stopped run with --startAfter <last id printed>.
 */
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { migrateRiders, parseCliArgs, summary } from "./migrate_b3_lib";

const args = parseCliArgs(process.argv.slice(2));
initializeApp({ projectId: args.projectId });

(async () => {
  const counts = await migrateRiders(getFirestore(), { ...args, log: (l) => console.log(l) });
  console.log(summary("riders/{uid}.payout", args, counts));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
