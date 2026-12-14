# functions/scripts

One-off and operator scripts. Each one is a dry run unless its header says otherwise. Read the header before you run it. Never point a script at production without `--project`.

## Batch 7 (cost)

### Release order (gates)

Do these in order. Don't start a gate until the one before it is done and checked.

1. **Budget alerts.** In the GCP console, set a budget with 50/90/100% alerts and a Firestore reads-per-day alert. These give the baseline the B7 savings are checked against.
2. **Indexes READY.** Run `firebase deploy --only firestore:indexes`. Wait until every new index (riders free-rider, inventory low-stock, products `isActive`+`name`, the `days.day` collection-group override) shows READY in the console.
3. **Presence backfill.** Run `backfill-b7-presence.ts`: a dry run first, then `--apply`.
4. **Pre-auth catalog check, before any rules deploy (B7-4, decision D2).** The new rules let only signed-in users list `products` and `offers` (`get` stays public). A customer build that lists either one before Firebase Auth has signed the user in would show an empty catalog. Confirm all of these, and stop here if any one fails:
   - **The B7-4 audit evidence still holds** (`~/.claude/plans/zyppi-batch7-artifact.md`, §6): the customer app has no guest mode; no website code reads `products` or `offers` (`frontend/` and `WEB/` grep, no hits). Re-run that grep on the release branch.
   - **The current customer build:** the router sends anyone without a saved sign-in token to `/slider` (`lib/routes/routes.dart`, `_redirect`). That token is local, so also check that Firebase Auth has a current user before the first catalog read (for example, after an app update or a cleared session). Only `/launch`, `/legal` and `/addPhone` are open without it, and none of them reads the catalog. Check that `lib/features/splash/presentation/zyppi_splash_screen.dart` still reads no products or offers, and that the catalog reads (`lib/core/data/firebase_catalog_repository_impl.dart`, `lib/core/marketplace/data/marketplace_repository_impl.dart`) only run from signed-in screens.
   - **The oldest customer version still in use:** in Play Console (Statistics, by app version) find the oldest version with active installs. Check out its tag or commit and repeat the check above, including any splash-screen prefetch.
   - If any version in use lists before sign-in: ship that customer fix first and wait for adoption before gate 5.
5. **Deploy functions and rules.** First set `INCENTIVE_LEDGER_FALLBACK_UNTIL` in `src/dispatch/pay.ts` to the deploy day + 7, as an India-time date. Then run `firebase deploy --only functions,firestore:rules,storage`.
6. **Presence backfill again** (`--apply`). This catches riders who went online between gate 3 and the deploy. Riders who are already online also fill their own fields at their next accepted ping (QA D-5).
7. **Rider-totals backfill, the same day, before 00:15 IST.** Run `backfill-b7-rider-totals.ts`, a dry run then `--apply`, before that night's `settleIncentives`. For 7 days `settleIncentives` also counts the old ledger and pays on the larger count (QA D-4). That fallback is a safety net, not a replacement for this backfill.
8. **`pingFreshSeconds` = 300 before the rider APK.** Set it in the admin rider config. With 300, the server idle heartbeat is 200 s (min(240, 300 − 100, 250 − 30)), and the new APK's heartbeat is clamp(300 − 50, 60, 250) = 250 s.
9. **Admin deploy** (delivery-admin web app).
10. **APKs:** seller (B7-6), then rider (B7-7), through the 6S release flow. Track adoption with the `appVersionCode` census.
11. **Website 90-day text,** only after `purgeDutySelfies` has cleared the backlog. Check that `cleanupState/dutySelfies.startAfter` is `null` after a run (a full pass) and that `lastResult.failed` is 0.

**Removing the incentives fallback (QA D-4):** after `INCENTIVE_LEDGER_FALLBACK_UNTIL` has passed, delete the constant, `ledgerOrderCounts` and its call in `settleIncentivesOn` (`src/dispatch/pay.ts`) in the next functions release. The `earnings` (`type`, `day`) and (`type`, `week`) collection-group indexes can go at the same time, unless something else uses them by then.

**Offers context version (QA D-1):** `config/offersContext.version` is server-only. `onStoreWritten` bumps it, and nothing else should. Rules close it (`config/*` is closed unless listed), and no app reads it.

### Backfills

Both scripts take `--project <id>` (required), `--apply` (otherwise dry run) and `--startAfter <riderId>` (resume). Both are idempotent: run one again and it reports `changed 0`.

| Script | What it does | When |
|---|---|---|
| `backfill-b7-presence.ts` | Writes `presence.{activeOrderId, offerOrderId, activeReturnId, offerReturnId}` as `null` where a rider doc lacks them. The free-rider dispatch query (`== null`) can't see a missing field. | After the riders index is READY, **before** deploying the B7-2 functions. |
| `backfill-b7-rider-totals.ts` | Rebuilds `riders/{uid}/days`, `weeks` and `months` totals (`deliveries`, `earnedPaise`) from the earnings ledger for the current month (Monday-aligned, at least the last 8 days). | **After** deploying the functions that add the totals, and before the rider APK or `settleIncentives` relies on them. |

```
cd functions
npx tsx scripts/backfill-b7-presence.ts --project <id>              # dry run
npx tsx scripts/backfill-b7-presence.ts --project <id> --apply
npx tsx scripts/backfill-b7-rider-totals.ts --project <id>          # dry run
npx tsx scripts/backfill-b7-rider-totals.ts --project <id> --apply
```

### Duty selfies: deleted after 90 days (D5)

The scheduled function `purgeDutySelfies` (`src/dispatch/selfie_cleanup.ts`) runs at 03:00 India time every day in asia-south1. Nothing needs setting up in the console.

- It lists the rider folders (`riders/{uid}/`) a page at a time, then lists only each rider's `duty/` folder. It never lists `kyc/` or any other folder.
- It deletes an object only when its name matches `riders/{uid}/duty/{file}` exactly and its `timeCreated` is more than 90 days old.
- It stops after about 7 minutes. The next night its listing starts after the last finished rider, from `cleanupState/dutySelfies.startAfter` (a listing `startOffset`, not a skip in code). The cursor is saved even when a listing fails; the run then reports an error.
- A delete that fails is counted (`failed`) and logged, and the rest carry on. The file is tried again on the next full pass.
- Each run logs one line. In Logs Explorer: `jsonPayload.event="selfies.cleanup"`, with `riders`, `scanned`, `deleted`, `failed` and `resumeAfter`.

**Do not use a GCS lifecycle rule for this.** Duty selfies (`riders/{uid}/duty/{millis}.jpg`) and KYC files (`riders/{uid}/kyc/{key}-{millis}.jpg`) share the `riders/` prefix and the `.jpg` suffix. A lifecycle condition can only match a literal prefix or suffix, so any rule that caught the selfies would delete KYC evidence.

The `riders/{uid}/selfies` Firestore rows keep the file `path`, so the admin selfie audit shows a missing image for a file after 90 days. Update the privacy policy wording to match the 90-day retention.

### Product photos

`storage.rules` now makes `sellers/{sellerId}/products/{file}` create-only, named `{millis}.(jpg|jpeg|png|webp)`. Seller app builds since `fc8e616` name them `{millis}.jpg`. The file can't change, so the B7-6 seller build can set `cacheControl: public, max-age=31536000` at upload. Updating metadata later is an update, and the rule refuses it.
