/**
 * Batch 3 (audit C-3): orders/{id}/private/ops for every order, then
 * (Phase B) the old copies off orders/{id}. Dry run unless --apply.
 * --project is required. Logic and counts: scripts/migrate_b3_lib.ts.
 *
 * Rollout (docs: ~/.claude/plans/zyppi-batch3-artifact.md):
 *   Phase A — after the rules and functions R1 are deployed:
 *     npx tsx scripts/migrate-b3-orders.ts --project <id>            # dry run
 *     npx tsx scripts/migrate-b3-orders.ts --project <id> --apply
 *   Phase B — only after functions R2 (old fields no longer written) has
 *   been live ≥ 48 h. Closed orders are scrubbed too (decision D4):
 *     npx tsx scripts/migrate-b3-orders.ts --project <id> --scrub
 *     npx tsx scripts/migrate-b3-orders.ts --project <id> --scrub --apply
 *   Resume a stopped run with --startAfter <last id printed>.
 */
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { migrateOrders, parseCliArgs, summary } from "./migrate_b3_lib";

const args = parseCliArgs(process.argv.slice(2));
initializeApp({ projectId: args.projectId });

(async () => {
  const counts = await migrateOrders(getFirestore(), { ...args, log: (l) => console.log(l) });
  console.log(summary("orders/{id}/private/ops", args, counts));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
