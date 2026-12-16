# Restored workspace verification

## Read-only checks

Run from the VEO application directory with Node 22 and the intended project's local environment. For the shared Supabase pooler, use a trusted certificate bundle as described in [Supabase SSL verification](https://supabase.com/docs/guides/platform/ssl-enforcement). Set NODE_EXTRA_CA_CERTS to the bundle path before starting Node. The local review machine has the public certificates in the ignored .vercel directory.

```powershell
$env:NODE_EXTRA_CA_CERTS=(Resolve-Path '.vercel/veo-supabase-public-roots.crt').Path
node --env-file=.env.local scripts/verify-veo-feature-readiness.mjs
```

This command checks metadata and aggregate counts in a read-only transaction. The application RPC inventory covers literal names used by direct calls and the calendar, report and archive helpers. A name match requires at least one service-role executable signature. Exercise overloads and dynamic calls separately on staging. The offline check is `npm run check:release`.

## Restored history

On 15 December 2026, the 222-file plan contained 211 matching receipts from the recovery project, seven changes with catalog evidence and four new receipts for the current project. The verifier pins the restored baseline to its project, normalized file inventory, individual receipt hashes and database evidence. It reports the three categories separately. A changed baseline, absent evidence or an unknown receipt requires investigation. The general installer still checks original destination identity. Never rewrite the source project or replay the baseline to clear an inventory warning.

The seven changes cover archive infrastructure, salary seeding, scheduler reads, the calendar archive, workspace links and 14-day calendar selection. If a future migration changes these functions or objects, compare a fresh installation with the target before revising the verification evidence. Keep the compact calendar readers on the restored project.

## Storage and scheduling

The database migrations installed function definitions only. Leave scheduled work and archive cleanup off during the pause. Before enabling any archive process, verify private storage and restore both copies of a synthetic archive. Check duplicate handling and replay protection. Measure the database, WAL and object storage separately. Track the event inbox and compact calendar tables across multiple readings. Archive cleanup deals only with aborted transfers. It does not reclaim normal live inbox or calendar rows.

History cleanup defaults to a dry run and reports candidates up to the per-table batch limit. Its write mode deletes eligible history. Treat execution as a separate retention decision. Never use cleanup or a queue claim as a health check.

## Verified reporting history

On 15 December the initial 168 manifests were verified in both private buckets and projected in one supervised schema transaction after a rollback rehearsal. The one-time script scripts/restore-veo-report-coverage.mjs is pinned to that snapshot. It must not be rerun against later manifests. A subsequent four-batch pass brought coverage to 172 manifests. New archive commits populate reporting in the same transaction. Migration 202612150010 provides the scheduled readiness check. See [storage protection](./veo-storage-protection.md) for the schedule and stop conditions.

The workspace export reader depends on migration `202612150005_veo_history_reporting.sql` and a completed backfill. Keep the old deployment paused during installation. Check capacity, backups, and the paused state before any rollout. Use the supervised restored-project migration procedure with a matching file receipt. Do not replay the original baseline. A running legacy export with an offset cursor must finish under the previous reader or be replaced with a new export. Do not mix partial CSV chunks across readers.

For one committed archive at the end of the sequence, the existing verification command accepts a lower bound and `--rehearse-history`. It checks both copies, restores into memory, and compares the projection with the original events. When pilot 169 was the last manifest the command was `node --env-file=.env.local scripts/verify-veo-archive-copies.mjs 168 --rehearse-history`. It refuses multiple manifests. Use verified TLS roots for the project.

After installing the migration on an authorized target, `node --env-file=.env.local scripts/backfill-veo-history.mjs` reads and verifies the newest remaining pair and prints its fingerprint. A supervised invocation with `--apply=<fingerprint>` projects that single verified pair. It requires the restored project, matching migration receipt, healthy capacity, optional work allowed, no active archive worker and no active Page export. A new fingerprint is required for each pair. Stop on any mismatch or pressure signal. Existing archived rows with empty payloads also need verification before being marked covered. The backfill never creates messages from cleared bodies. Leave the scheduler disabled through recovery.

Check `scripts/verify-veo-feature-readiness.mjs` for zero outstanding projections and no exposed functions or private tables. Compare new full and selected CSVs, payroll, Page access, historical calendar and demographic sources on staging. Test the largest Page with production-like time and memory limits. Raw archive downloads remain owner-only. An incomplete projection blocks the affected Page's exports and demographic extraction. Keep the previous verified copies, do not replay the webhook stream, and leave transfers off if any check fails.

## Production preflight and capacity

While paused, use `node scripts/verify-veo-vercel.mjs` from the linked Windows checkout. It checks project membership, the package Node version, production environment names and production-only Sensitive storage for both history keys. It requests metadata without decryption. A passing result cannot prove the deployed values or external connections. Check the bridge's HTTPS origin and shared secret on both systems before allowing delivery. The scheduled chatbot requires `VEO_CHATBOT_ENABLED=true`. The workspace worker reports `delivery_configured` separately from salary maintenance.

On 15 December 2026 VEO was configured for Node 22.x with Database 2 history and customer profile reads enabled on the next deployment. The scheduled chatbot and new conversation routing were set to false. Event archiving already had its server opt-in. Keep the Windows scheduler off during release verification. Check the current metadata before acting on the snapshot.

The existing Jaucian integration needs its matching production `VEO_JAUCIAN_SECRET` and the verified service origin. A fresh secret set on only one side will break authentication. Do not rerun the initial workspace preparation for an existing launch. It changes the shared secret, group configuration and workspace switches. Once the service is available, verify the read-only workspace directory for the current tenant without invoking handoff or dispatch.

The sync, export and follow-up routes now require the same `Authorization: Bearer <CRON_SECRET>` header as the coordinator. Review any external schedules before resume. Keep one scheduler per responsibility. Workspace sync remains a no-op for historical imports. Optional work may defer under capacity pressure. A failed health probe discards suppression hints. Fresh hints expire after 75 seconds. The collection, receipts and financial queues keep independent guards.

Run `node --env-file=.env.local scripts/veo-capacity-report.mjs --growth` for a read-only demand scenario. It groups retained events by receipt day, calendar entries by occurrence day and contacts by creation day for the previous 45 complete Manila dates. It estimates daily bytes from each table's allocated size including indexes and uses the 90th percentile of nonempty days. It excludes WAL, other tables, churn, discarded data and object storage. This is a stress scenario, not a prediction of billable usage. `scripts/verify-veo-feature-readiness.mjs` reports negative headroom and fails when database size reaches the existing 400 MB optional-work cutoff. Review actual organization usage and the application thresholds together. Never infer available billing quota from a filesystem reading.

The application build gate includes `scripts/api-boundaries.test.mjs`. The test imports every API handler, checks every exported HTTP method against the workspace middleware with the network disabled, and verifies local scheduler route methods. It does not execute business actions. Set `VEO_WRITE_AUDIT_REPORT=true` during the test in a checkout with a .next directory to save the matrix at `.next/api-boundaries.json`.

## Backlog and report recovery

Run `node --env-file=.env.local scripts/veo-capacity-report.mjs --queue` with the verified database CA configured. This uses one read-only snapshot and scans the inbox in small physical ranges. It reports counts by event type, state and age, failed counts and peak attempts. The customer classification uses the queue's message predicate. Other messages may include staff actions and require their normal attribution and handoff checks. The age buckets use stored occurrence time. A seven-day follow-up policy does not authorize deleting older business records.

Workspace replay uses the event timestamp or the original entry time. Invalid timestamps stay queued for review. Expired or superseded customer events retain attribution, process stop requests and cancel obsolete follow-ups without requesting profiles, starting workflows or generating replies. Older refusals yield to newer customer messages. Explicit opt-outs still stop automation unless a newer reviewed reset exists. Recheck the automation deadline before each reply. Failures remain queued with bounded error categories and exponential delay capped at six hours. Inspect long-running failures before resuming because they can hold up later events in the same conversation.

Use `node --env-file=.env.local scripts/verify-veo-archive-copies.mjs 0 --rehearse-all-history` for a supervised read-only rehearsal. Each manifest requires two private downloads. Budget for Storage requests, logs and egress. It checks the compressed and raw hashes, replay order and snapshot stability. The in-memory PostgreSQL instance applies the reporting projection twice, checks idempotence and compares restored keys, times and message fields for each manifest. Empty reports are counted separately. The input and restored views share the projection's message-field extractor. A successful comparison cannot recover content missing from the archive or prove production RPC timing. Keep the production scheduler off during the separate supervised backfill.

For temporary disk use, the capacity report includes PostgreSQL's cumulative database counters. Add `--spill` on a Supabase instance with statement statistics in the extensions schema to see top-level query totals by approximate workload. The two counters have independent reset dates. Query text matching may include maintenance and audits. Compare changes between samples within a single counter's reset period. Temporary writes do not measure retained size, logs or billing.

## Calendar date index on the restored project

Migration 202612150006 runs independently of the pending reporting migration 202612150005. It keeps the original index name and includes only inbound rows. Keep the complete conversation index and primary key. The scoped verifier `scripts/verify-calendar-date-index.mjs` checks a paused project, available resources, migration receipts and sampled query results. Its default mode rehearses and rolls back. It expects the prior index and must not be rerun as an installer after the change.

On the hosted dataset, selecting the oldest 100 non-manual rows for the optional archive took 248 ms after the change versus 36 ms before. Keep automatic transfers disabled and benchmark throughput before any sustained archive job. If reverting the optimization becomes necessary, perform a separately reviewed migration during a maintenance window. Build a full B-tree on (page_id, occurred_at) with a temporary name, verify it, then swap the two date indexes inside that transaction. Allow space for the full index and the write-ahead log. Keep the original migration receipts.

While reporting is still pending, `node --env-file=.env.local scripts/rehearse-veo-reporting-schema.mjs` verifies the one remaining schema change on the idle restored target inside a rollback-only transaction. It confirms that uncovered archives block readiness. Only use this while the deployment is paused. It does not perform the backfill.

## Budget maintenance on December 15

Migration 202612150008 keeps the archive position unique as the primary key, with an immediate equality exclusion constraint on the original non-null binary event key. The archive writer still inserts all three fields and uses exact matching. Do not switch to an upsert targeting the old primary key. Future restore checks must compare all keys and archive ordinals. To reverse in a reviewed transaction, retain a unique constraint on the archive position, rebuild the original event-key primary key, verify the exact lookup map and only then retire the exclusion index.

Migration 202612150009 limits the pending conversation index to conversation and receipt time. The worker still orders equal timestamps by the original event key. A second partial index supports pending reads by receipt time. The verifier only uses the read portion of the claim query. For a rollback, restore the previous three-column partial index with the original name and remove the additional receipt-time index in a single reviewed transaction.

The two migration-specific verifiers require the pre-change schema. Both enforce an idle target, recent resource readings, schema receipts and a confirmed Vercel pause. Each commits only after a matching rehearsal fingerprint and repeated comparisons. Do not run them again against the migrated project.

The inbox primary key experiment in `scripts/sql/veo-inbox-equality.sql` is outside the migration directory. Run it only through `scripts/rehearse-inbox-equality.mjs`, which rolls back. An exclusion constraint enforces complete non-null equality but cannot serve as a primary key for external tools. Check external writes, primary-key upserts, foreign keys and replication requirements before deciding on a separate release. The old one-off maintenance script for the retention index also expects the original primary key. The pre-optimization rehearsal measured an index delta of 49,135,616 bytes. Remeasure after any schema or workload change.

## Supervised inbox compaction rehearsal

From the app directory, with the verified database CA configured, run `node --env-file=.env.local scripts/rehearse-inbox-compaction.mjs` during a quiet maintenance window. It takes no arguments and has no commit mode. It requires the linked pause, project and schema checks, idle maintenance locks and fresh capacity samples. Use a direct or transaction-pinned connection. Allow several minutes for the paced run. This is a full-table workload that consumes temporary disk and CPU. Do not schedule it.

The script uses a repeatable-read snapshot with an 8 KiB block check. It builds both key alternatives only on temporary copies. It measures the table in 2,048-block ranges, rolling each back before the next. The compact-only estimate substitutes the repacked heap and rebuilt primary key and holds secondary index sizes constant. Small tables add allocation rounding.

A second pass partitions the snapshot on the server. It copies every excluded event to a temporary inbox with the same indexes. Eligible events contribute exact replay keys and compressed reporting fields to two other temporary tables. Groups are approximations within a Page and a 64-block window. The worker's 250-row and 256 KiB limits still apply. The comparison checks every unfinished row and the set of 20 next candidates against each temporary key design. No claim function runs. The temporary tables have no source triggers or external consumers.

Use only a result with `passed=true`. Check the post-rollback file IDs, queue counts, archive totals and current database allocation. The modeled archive subtotal **excludes** new manifests, Storage object metadata, copied file contents, transaction logs, growth during transfer and any rewrite overhead. Estimate those separately. A run cannot validate external primary-key upserts, restore, storage quotas, real deployment timing or the peak requirements of a live table rewrite.

## Calendar conversation index comparison

Use `node --env-file=.env.local scripts/rehearse-calendar-indexes.mjs` from the app directory with the verified database CA configured. This is a supervised workload for the paused project. It accepts no parameters. It uses the existing project, migration, idle-worker and host checks and opens a repeatable-read transaction. Allow at least 950 MiB available disk and 120 MiB available memory before starting. Stop if the resource checks fail.

The runner builds a session-local copy on the database host. It retains the inbound date lookup and varies only the conversation lookup. Each candidate must agree with the original for every incoming message, including Page and exact message ID, same-day replies and the inclusive 24-hour window. It compares five additional query results and records three-run median server execution times. The busiest case covers the final 24 hours in the 20 conversations with the most outgoing messages. The post-rollback check compares counts, allocation and live file IDs. No activation mode is included.

Use the full-schema test in `src/lib/__tests__/veo-calendar-compaction-sql.test.ts` for employee ownership, salary, finance, historical messages and report comparisons. The temporary-table timings exclude network latency, production concurrency, index-only access on vacuumed pages and any effect of changing the live query plans. A smaller index can still increase reads. Preserve Page filters on every query and keep the original primary key for manual message reconciliation.

## Archive replay and reporting storage study

Run `node --env-file=.env.local scripts/rehearse-archive-layout.mjs` from the app directory with the verified database CA set. This is a supervised measurement for the paused project. It takes no arguments and has no commit mode. The host checks require more than 950 MiB available disk, at least 120 MiB available memory at startup and an idle maintenance window. Allow several minutes. Do not schedule the study.

One repeatable-read transaction first copies the existing archive keys and report rows into session-local tables, checks them, and rolls back to a savepoint. A second phase processes the inbox in physical ranges with the same seven-day exclusions, Page grouping and count and size ceilings as the compaction model. It skips copying ineligible rows. Measurements include each temporary table, TOAST and its indexes. The existing and future datasets are measured separately. Do not add the two savings figures to a projection that already deducts either one.

The trial stores a complete array of binary event keys in the original archive order. A GIN lookup using the first 16 bits of SHA-256 locates candidate arrays. A full byte comparison determines identity and the original ordinal. The smaller report reuses the key for a canonical first message ID only when its reconstruction matches exactly. Text, evidence, timestamps, sender filters, additional messages, empty reports and unfamiliar key formats are preserved. Verification compares all key positions, full JSONB reports and sender arrays. Miss and hit probes are sampled. Report size excludes the binary archive copies in Storage, manifests and file metadata.

The trial has no supported production writer. GIN cannot enforce the current cross-archive uniqueness guarantee. Keep the live exclusion constraint. Before considering a rollout, test concurrent duplicate delivery, atomic archive commits, retry and restore, late arrivals and read costs with the real writers. Keep the installed report and replay readers intact until those checks pass. The study does not fetch private files, change the automatic capacity cutoff or start a queue.

## Shared message identity and archive batch rehearsal

These scripts are local experiments. Do not install the SQL under `scripts/sql/` as a migration. Use an isolated Windows x64 environment with Node and the application dependencies. From the app directory run the following commands.

```powershell
npm.cmd install --prefix ../../.report-work/identity-pg17 --ignore-scripts --no-audit --no-fund @embedded-postgres/windows-x64@17.12.0-beta.19
node scripts/rehearse-full-archive-batches.mjs
node scripts/rehearse-shared-identity.mjs
node node_modules/vitest/vitest.mjs run src/lib/__tests__/veo-calendar-compaction-sql.test.ts --maxWorkers=1 --hookTimeout=120000 --testTimeout=60000
```

The first runner exercises a seven-bin packer with one Page at a time. Each output file stays within 250 rows and 256 KiB uncompressed. The generator uses known tier totals with constructed Page distributions. The two in-memory copies verify checksum and recovery behavior. Artificial padding compresses very easily, so the observed compressed bytes are unsuitable for estimating provider usage.

The second runner starts an isolated PostgreSQL 17.12 instance on loopback with a disposable password and databases. Its six-event fixture uses the application key codecs. It tests read-committed transaction locks, rollback, retries, identity and position checks, exceptions, permissions, and reconstruction from a verified copy plus a separately seeded calendar. The trial pins the external Page mapping and blocks edits to linked calendar rows. A real release would need supported Page changes and calendar correction and recovery behavior. The full-schema fixture compares reconstructed keys and reports using a separate trial schema inside an isolated transaction.

This is not a production writer. There are no hosted credentials or transfer calls in these runners. The verified lines and trusted manifest must come from independent durable copies before any retirement. A release would need integration with current ingest, direct-write guards, archive/export coordination, old manifests, report projection, recovery, and access control. Rehearse against a restored database and verify storage and peak disk before considering a rollout. Never run a lab SQL function against production.

## December 15 supervised maintenance on the restored project

The live project has migrations 202612150011 through 202612150013. The one-time installers check the original definitions, object identities, Vercel pause, database leases and migration receipts. Leave the installers out of startup and cron. They expect the state before installation.

- Migration 011 narrows the calendar conversation lookup. The primary key, Page checks, inbound index and report filters retain Page identity. To revert in a subsequent migration, build the original nonunique index on `(page_id, client_psid, outbound, occurred_at)`, repeat the inbound and reply comparisons, then swap the lookup names in one transaction.
- Migration 012 limits two reporting indexes to dated contacts. The general recent and fallback indexes still cover undated contacts. A subsequent rollback migration can rebuild the original indexes without the predicates, keeping the included pipeline stage on the first date. Repeat all four sorted contact checks before swapping. Leave the original migration receipts intact.
- Migration 013 installs two private review functions. The scheduled worker does not call them. Keep execution revoked from all application roles. The readiness report checks privileges and shows aggregate queue failures without returning customer content.

The one-time `scripts/reconcile-veo-echoes.mjs` run reviewed 49,545 unfinished rows in ordered groups. It completed 47,463 Page echoes across 25 transactions. Each group acquired maintenance and table locks, repeated eligibility checks and compared SHA-256 digests of every field except status and the derived conversation key. The runner preserved attempts, errors and content. It did not invoke the webhook, send messages or remove records. An ordinary vacuum between groups permits page reuse. Only a measured reduction in allocated bytes counts as reclaimed space.

For an interrupted run, inspect the durable queue before retrying. Each batch has its own commit boundary. A receipt written before a rollback can exist for a batch that never committed. Preserve the private `.vercel/echo-receipts-*` files with the maintenance records. Do not publish them. Reconcile only against the original project while all workers remain paused. For a reversal, test first on a restored copy. Match each SHA-256 key and the SHA-256 digest of the UTC JSONB row excluding `status` and `conversation_key`. Require exactly one unchanged, completed, unleased, zero-attempt row per receipt and verify no archive or later processing intervened. Stop on any mismatch. Restoring `queued` under the same locks lets the lane trigger regenerate the conversation key. Validate the resulting order before any restart.

The supervised `scripts/compact-veo-queue-indexes.mjs` runner checks the original inbox file, counts, definitions and index validity. Its default transaction rehearses and rolls back. Only the matching fingerprint allows the repeat run to commit. Savepoints undo any rebuild that would not shrink its index. If a guard fails, examine the new live measurements before proceeding.

## Compact archive reports

Migration 202612150014 leaves the archive objects, original manifest digests, replay key equality constraint and ordering intact. The existing verified commit now projects new reports into a smaller format. When the first message ID round trips through the exact binary key, the report can store its one-based position. Unknown formats and other messages stay inline. A SHA-256 proof covers the full original JSONB events in UTF-8. Both the demographic and export readers expand before use and check that proof. Missing, corrupt and mismatched references raise errors. The sender filter is unchanged. Legacy inline rows and previously verified empty projections remain readable.

The one-time `scripts/install-veo-compact-history.mjs` installer expects the specific 172-manifest restored snapshot and a complete verification from `scripts/verify-veo-archive-copies.mjs 0 --rehearse-all-history`. Save that aggregate JSON in the workspace under `.report-work/veo-history-restore-172.json`. It includes the fingerprint for the two private copies, their live object versions and exact keys. The installer checks those again during installation. Its first pass rolls back. The commit pass requires the same deployment state, evidence, fingerprint and successful rehearsal output. The installation also rewrites the existing projection table in one transaction. Do not schedule this installer.

For subsequent capacity studies, run `node --env-file=.env.local scripts/rehearse-inbox-compaction.mjs --compact-reports` from the application with trusted TLS roots configured. The runner requires the paused project, available host resources and no active transfers. It compares temporary compact and original reports and verifies every pending row and the next queue selection. It uses the existing 64-block Page grouping estimate, 250-row limit and 256 KiB ceiling. Allocations are transient until rollback. The metadata estimate scales current manifest and object table allocations by modeled groups. File content, peak transaction logging, throughput and future activity are separate.

To revert in a subsequent migration, first prove the restore on an isolated database. Under the maintenance locks, expand all packed rows through `app_private.veo_history_expand`, compare the results with the verified independent projections and clear the proofs in the same transaction. Only then restore the prior reader and writer definitions. Preserve the preexisting projection hook, access grants, migration receipts and exact key indexes. If a proof fails, reconstruct the report from the verified archive pair and the original manifest before proceeding.

## Live archive grouping and recovery

Migration 202612150015 changes the selector used by both supervised and scheduled archive work. It examines at most 4,096 eligible tuple locations within a 512-block window per pass. It picks a single Page, counts the actual UTF-8 bytes and line breaks, and returns at most 250 lines under the 256 KiB limit. A staged pair takes precedence. It advances past the current window only after no eligible events remain. The original lease, capacity, export, version and exact source checks remain in force. The project inventory requires the new function fingerprint only with the correct migration receipts.

The previous 64-block sizing studies describe earlier releases. The new selector still uses a bounded window. It does not combine unrelated Pages or promise the group counts from the cross-window estimate.

### Supervised operation

Use the trusted certificate bundle and the verified restored project environment. The maintenance runner checks that Vercel is paused and the database has no active jobs, outstanding exports or other maintenance leases. Inspect the installed archive readiness function and the current maximum committed archive number. Keep unscheduled and local dispatchers disabled.

Run `node --env-file=.env.local scripts/veo-supervised-archive.mjs 1 LAST_COMMITTED_NUMBER` for one batch, substituting the observed number. The runner accepts one to four batches and is restricted to this paused snapshot by its pending count, error count and combined inbox and archive count. The expected number is checked before taking a lease. Every invocation also checks a new host sample, both storage limits and the catalog. A failed preflight authorizes no transfer. On a staged or interrupted result, inspect the last committed number, pair and lease before resuming through the same verified worker. A missing or failed receipt after a network interruption is not proof that the database rolled back.

The runner verifies both hosted copies, then writes and reopens an independent encrypted recovery file before the database retires the source. The recovery directory is under `%LOCALAPPDATA%\VEO-Recovery` in a project subdirectory. Each file includes a staged manifest and the exact compressed bytes. Windows DPAPI ties access to the current Windows user profile. Preserve that profile and treat these files as private. A file by itself cannot establish whether a transfer committed. The supervised local copy is additional to the two hosted files. The ordinary scheduled worker does not create Windows copies.

Use `node --env-file=.env.local scripts/verify-veo-local-recovery.mjs FIRST LAST` with inclusive archive numbers to check up to 128 positions. The reader opens the encrypted files, verifies the raw and compressed digests, checks the hosted manifest versions and matches every replay identity and ordinal. It never reinserts events. Restore into an isolated database for recovery testing. Avoid inserting archived rows through an operational webhook or overwriting a verified file.

### Physical space

After a verified series with no staged data, the paused-project index runner supports `--after-archive`. Its default transaction rolls back. A second invocation with `--commit=FINGERPRINT --after-archive` repeats the same checks. It rebuilds the inbox primary key with a temporary 93% leaf fill setting and resets the original option before commit. This leaves less room per leaf during the shrinking phase. Increased writes can cause earlier page splits. Keep the normal default for future builds. The profile index is retained in its original form if rebuilding yields no savings. The operation requires an unchanged heap, valid indexes, exact index definitions, consistent row counts and measured savings. It does not rewrite the inbox heap. Avoid running it for each batch.

## Follow-up archive capacity checks

The supervised archive runner checks the rolling pair total and reserves 524,288 bytes per new pair for one to four batches under the 6,000,000-byte limit. A negative readiness result with reason `daily_limit` stops new transfers. Wait for usage to roll out of the window. A successful archive readiness check is separate from the automatic work threshold, project billing limits and account-wide usage.

After the transfer checks, `scripts/veo-archive-vacuum.mjs` measures estimated reusable space inside the live inbox. The default mode only measures. If available, it uses PostgreSQL's free space map within a transaction and rolls back the diagnostic extension if it was absent. The optional `--reuse-pages` mode runs a standard vacuum with truncation and parallel workers disabled. Compare the original file, pending and failed counts, archived totals and row counts. The map reports approximate space inside allocated pages. Do not subtract it from the allocated database size or treat it as returned disk space.

`scripts/rehearse-veo-native-storage.mjs` uses only temporary tables. It copies a repeatable 4% sample of inbox pages and the audit table. It measures the existing layout against PostgreSQL inline compression with a lower TOAST threshold and compares every field using the original keys. Treat measured differences as specific to the sample. The runner rolls back, verifies the original file identities and does not touch archive manifests.

Run `node --env-file=.env.local scripts/veo-capacity-report.mjs --archive-window` to check the current reservation and the earliest Manila time at which the rolling allowance could admit a run. This is a read-only estimate. Recheck all gates at transfer time.

Migrations 016 and 017 were applied through the one-time source and bot-filter installers after rollback rehearsals. Migration 016 retains the calendar covering index, conversion reporting index, creative lookup and contact primary key. To revert, use a new migration to restore `idx_ad_contact_sources_page_first` on `public.ad_contact_sources(page_id,first_inquiry_at,origin_ad_id)`. Repeat the calendar, conversion, refresh, ad and range checks. Migration 017 retains the general Page and date lookup and specializes the bot filter for disabled contacts. If the distribution changes materially, measure count and page latency for both filter values. To restore the original index in a new migration, build the full lookup on `public.contacts(page_id,chatbot_enabled,last_interaction_at DESC NULLS LAST)`, verify results and swap names in one transaction. Preserve all prior receipts.
