# Database storage protection

## Verified history transfers from 27 December 2026

The 400 MB optional work pause also stops the hourly object archive. It does
not stop live Facebook events. A separate [Windows task](../scripts/install-live-offload.ps1)
checks Core every ten minutes while the operator is signed in, online and
the machine is awake. Keep the general laptop cron disabled. The database
monitor and hourly object archive have their own schedules.

The [transfer worker](../scripts/offload-live-history.mjs) starts at 330 MB,
or at 300 MB when the seven-day projection is at risk. It checks current
maintenance, memory, load, pressure, disk, exports, leases, both destinations
and the existing event age and identity rules. It moves up to four groups
of 1,500 events per run. Interrupted batches may be larger. Database 2
serves encrypted history to existing readers. Database 3 retains an
independent encrypted recovery copy of new transfers. Leave its production
read switch off. Neither destination receives the live customer master,
financial ledger or unfinished queue. Calendar links and replay keys grow
on Core and previously allocated space can be reused. This is finite capacity.

Use PowerShell in the application directory on the recovery machine.

```powershell
Get-ScheduledTaskInfo -TaskName 'VEO-Verified-History-Offload'
Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA 'VEO-Recovery/live-offload.log') -Tail 10
$env:NODE_EXTRA_CA_CERTS=(Resolve-Path '.vercel/veo-supabase-public-roots.crt').Path
node --env-file=.env.local --env-file=.env.shard03.local scripts/verify-live-offload.mjs
node --env-file=.env.local --env-file=.env.shard03.local scripts/veo-shard-capacity.mjs --include-standby
```

Run verification between transfers. The first check compares new batch
counts on all three databases, reopens every new local backup and samples
authorized history reads per Page. The second measures the broader Core
and History inventory and capacity. A successful task exit can include a
resource pause or no eligible records. Check the last committed count.

Disable the dedicated task to suspend transfers and let the active batch
finish. Keep the encrypted local recovery directory, its Windows account,
both separate keys and online-pending.json. On interruption the worker
reopens those exact batches, verifies already committed remote data and
rechecks every original record. If those records changed, stop and
reconcile the affected batches. Do not discard the journal, remove
unmatched ciphertext, replay messages or reset leases. The third copy
uses the same batch and event key with THIRD_HISTORY_OWNER and its own
historyCodec. Recover the original pointer from the local backup before
attempting restoration. A deployment that only reads Database 2 cannot
fail over to Database 3 automatically.

Physical reclamation is supervised only. The [inbox tool](../scripts/reclaim-offloaded-inbox.mjs)
previews allocated and live space by default. Its --apply mode requires a
small idle inbox and compares ordered row digests and all index definitions
inside a time-limited transaction. It can briefly block reads and writes.
Never add this rewrite to the recurring task.

## Archive recovery from 21 December 2026

Migration `202612210001` handles a worker that staged a manifest but did
not finish uploading either private file. At the next successful lease,
the database marks the stage aborted only if it is more than two hours old,
there is no storage object in either bucket, and there are no recorded object
versions, commit time, reporting projection or replay keys. The inbox rows
remain available to the normal selector. An HTTP download error alone cannot
authorize this operation. If one copy survives, the regular two-copy worker
retains responsibility for recovery. The rollback script for the migration
is in `../../.report-work/usage-1221/rollback-archive-recovery.sql`.

The normal scheduler and API still pause optional work at 400 MB. An
explicitly supervised PostgreSQL owner session can archive completed events
out of Core up to 440 MB using the application name `veo_supervised_recovery`
and the session setting `veo.archive_recovery=on`. Keep both settings confined
to that connection. The guard also requires a current worker lease, fresh
healthy maintenance and resource readings, no resource pressure and more
than 850 MB of available disk. Regular tenant, export, verification and
storage budgets continue to apply. Use the existing worker and make a
protected local recovery copy before each commit. Never change a lease
or force a retry while the previous one is active.

The rolling budget counts both compressed copies and reserves room for
one maximum-size pair before each new batch. A `daily_limit` deferral can
therefore occur below 6 MB. Leave the scheduler running and check for
new committed batches after the prior transfers age out. Check the archive
result separately from the health check. A successful health check does
not confirm an archive commit.

Run `scripts/sql/test-archive-recovery.sql` as the maintenance owner to
check the installed trigger body on temporary fixtures in a rolled-back
transaction. The test does not start workers or read customer messages.

## Completed broadcast copies from 19 December 2026

Migration `202612190001` lets the existing worker archive a narrow class of
outgoing Facebook notifications six hours after both receipt and occurrence.
They must be completed plain API text echoes with no processing attempts,
no pending conversation key, no error or lease, the correct Page and a matching
outgoing calendar record. Customer messages retain the seven-day minimum.
The worker checks eligibility during selection, staging and locked commit.
The existing private copies, exact replay keys, export guard, reporting
projection and daily object budget are unchanged. An interrupted transfer
can leave a staged pair for the next normal run. Keep the original rows
until the worker verifies both files and commits.

## Active production schedule from 17 December 2026

Core runs two independent jobs. The existing five-minute job remains responsible
for upkeep. The new `veo-storage-watch-v1` calls the hosted database-health
route every minute and requests event archiving when due, at most once per hour.
This works while the laptop is off. Both routes still require Vercel to be
available. A paused deployment interrupts these checks. Leave the duplicate
laptop scheduler disabled. The archive endpoint independently enforces its
lease, resource checks, storage budget and two-copy verification.

Use the owner dashboard under Collection health for advance warnings. The
scheduled job records the most recent outcome per route and emits a database
warning on transitions. No email or Telegram notification is configured.
Run these commands from the application directory to inspect live status.

```powershell
$env:NODE_EXTRA_CA_CERTS=(Resolve-Path '.vercel/veo-supabase-public-roots.crt').Path
node --env-file=.env.local scripts/storage-watch/install.mjs --status
```

Exit 0 means no alerts. Exit 2 means review capacity or a deferred or overdue
archive. Exit 1 means a monitor fault, paused schedule, or verification failure.
Check the HTTP codes and last success times. A successful cron invocation by
itself does not prove the downstream call succeeded. The owner dashboard and
the storage monitor cover storage only. Salary and operations upkeep are separate.

For supervised maintenance that requires background jobs to be idle, use
`--pause` in place of `--status`, wait for any in-flight request and archive
lease to finish, and check timestamps. Use `--resume` after maintenance and
check for two fresh runs. Both commands act only on the storage watch. The
independent five-minute protection job stays active. Use `--rotate` after
updating the existing scheduler authorization in the hosted and local settings.
No secret belongs in a command, job definition, or report.

The installer targets the pinned Core project. It uses a private schema and
the PostgreSQL HTTP extension there. Only the scheduler owner has access among
the tested app and scheduler roles. The encrypted credential depends on a
separate Supabase Vault key. The watch calls only the fixed production routes.
The installer uses `--trial` to rehearse setup inside a rolled-back transaction.
The trial writes live health measurements through the hosted route and suppresses
archive calls. Use `--install` only on a new, verified target without the watch.
These operational objects are separate from application migrations.
Run `node scripts/storage-watch/rehearse.mjs` against the isolated local pilot
to exercise the scheduling rules with mock responses.

## Two live databases

Migration `202612150029` adds growth tracking to Core. Database 2 uses
`database/conversation-shards/storage.sql` for a service-only size measurement
and checks before and after optional history inserts and profile writes. These
writes stop at 350,000,000 bytes. Existing reads and essential work have separate
paths. Database allocation can still grow through essential writes, aborted
transactions, indexes, logs or other tenants of the disk.

The five-minute Core job records one allocation sample per hour. The health
route also requests Database 2 size and data disk space when the server has
`VEO_SHARD_02_READS=true` and the verified owner connection. Each database has
192 hourly slots. The estimate uses the highest daily rate measured over about
6 hours, 24 hours and 7 days, with a floor of 28,687,258 bytes per active day.
That floor is the historical 90th percentile from 31 retained active days before
the move. Each database is tested separately. A missing observation remains
unknown. A quiet period during a deployment pause cannot lower the floor.

The owner view warns if seven days at that rate would reach 400 MB. To reserve
three full busy days for essential work, historical imports pause if either
database would reach 400 MB within three days or already uses 350 MB. They also
pause when Database 2 measurements are missing, over three minutes old, or
show at most 512 MiB or 30% free disk. Existing Core disk and resource checks
still apply. These checks do not authorize a deployment or enable any worker.

With the trusted CA configured as below, use these commands from the project.

- `node --env-file=.env.local scripts/refresh-storage-health.mjs` records one
  bounded measurement of both hosts without starting the application. A failed
  measurement records the failure. Exit 1 means monitoring or upkeep failed.
  Exit 2 means the measurement succeeded and capacity needs attention.
- `node --env-file=.env.local scripts/veo-shard-capacity.mjs` independently
  reads both databases, checks directory counts, and reports the scheduled
  checkpoint separately. Exit 2 signals an outstanding check or capacity risk.
  Use this heavier inventory on demand.
- `node --env-file=.env.local --env-file=.env.shard03.local scripts/veo-shard-capacity.mjs --include-standby`
  adds a separate read-only sample of Database 3, including allocation and free
  disk. It requires standby reads to remain disabled. The scenario reserves
  seven days at the stress floor on the standby and uses the current stress
  estimates on the active pair. It compares the required reductions on Core
  and Database 2 with space left on the standby. The estimate assumes equal
  bytes freed and allocated. Index growth, compression, and space retained
  after deletion can change the outcome. Measure each host after any pilot.
  This command neither schedules monitoring nor authorizes transfers.
- `node --env-file=.env.local scripts/veo-capacity-report.mjs --archive-window`
  shows the earliest time another whole archive pair can fit the daily allowance.

During a deployment pause only the Core database job runs automatically.
Database 2 enforces its local write limit even when the application is offline.
Paired monitoring and automatic archiving require the updated application and
its scheduler. Check the latest timestamp and capacity before restarting traffic.
If seven days do not fit, reduce net growth or add capacity. Do not assume a
successful archive immediately releases allocated PostgreSQL space.

The earlier PostgreSQL incident included disk exhaustion during WAL startup.
Database size alone cannot measure that risk: WAL and other files also occupy
the data disk. The new project's baseline was about 89 MB of database data with
1.66 GB available on its 2.08 GB data disk. These are time-specific readings.

Migration `202611100001` defines an independent five-minute database job.
The job only runs when enabled. Migration `202612030002` retired payload clearing.
Migration `202612150002` removed its obsolete index. The archive worker preserves
completed event payloads in two verified copies and retains replay keys. Age alone
does not remove an event. Database maintenance can retire cron execution records
older than seven days. Queued/processing events, contacts, tags, knowledge, source
facts, sales, payments and financial history are retained. A shared advisory
lock prevents overlapping retention batches. Cleanup is independent of Vercel,
planning, Facebook and AI. Autovacuum thresholds are lowered for the event inbox
and contacts so dead tuple space can be reused sooner. No blocking VACUUM FULL,
database reset or replication-slot deletion is performed.

When enabled, the VEO scheduler calls the database health route every minute.
It reads Supabase Metrics API `/data` available bytes (including filesystem reservations),
disk capacity and WAL size, and saves only one private health checkpoint. Missing
or failed metrics remain unknown/stale; database size never substitutes for disk
space. The checkpoint does not accumulate a new history row each time. The
combined RPC returns the scheduler snapshot in the same request. The owner
dashboard polls every three minutes and supports a manual refresh. When the
Database 2 checkpoint is stale, the owner report can request a fresh read-only
measurement. The separate reading never changes import permissions or the
scheduler checkpoint. A server with the standby connection configured and
standby reads disabled can show Database 3 separately. Otherwise it appears
as monitored separately. Keep standby credentials on the operator machine.
The dashboard distinguishes current usage from a busy-day projection. An overdue
check can pause optional work by itself. The dashboard flags stale measurements
separately and hides expired workload values. Current allocation and low disk
space on a verified Database 2 reading still trigger a warning during a pause.

## On-demand capacity review

Use a trusted Supabase CA bundle as described in [database verification](restored-database-verification.md).
With NODE_EXTRA_CA_CERTS set, run `node --env-file=.env.local scripts/veo-capacity-report.mjs`.
The report reads PostgreSQL in a read-only transaction and takes one host metrics
sample. Use `--detail` for occasional age and eligibility checks, which scan the
inbox and calendar tables. Avoid scheduling the detailed scan.

Check [Supabase Usage](https://supabase.com/dashboard/org/_/usage) separately for
organization-level billing. PostgreSQL WAL, database cron history, application
audit records and Supabase Logs Ingest are different measurements. Removing
database records does not reverse logs already ingested.

The owner sees storage details in Collection health and a dashboard notice when
attention is needed. Other workers cannot read infrastructure measurements.
Metrics older than 15 minutes and cleanup older than 20 minutes are visible
failures. The app warns when the data disk reaches 70% used or has 512 MiB or less
available. At 80% used or 256 MiB available, optional bulk syncs and enrichment
pause. A separate conservative 500 MB app database budget warns at 350 MB and
pauses optional growth at 400 MB. This budget does not assert a platform quota.

Optional work also pauses if monitoring or cleanup is stale. It returns a
retryable failure without acknowledging an unsaved batch. It resumes after
fresh measurements and cleanup establish adequate capacity. Normal inbound
collection, contacts, tags, reads and financial actions are not gated by this
optional-work check. Provider incidents and unlimited essential-data growth
remain possible; finite storage cannot guarantee perpetual availability.

Independent cleanup runs in PostgreSQL. During normal operation the application
scheduler monitors physical space. Monitor both jobs and the owner notice.
Review retained business data growth before reaching the app budget.

Migration `202611200001` removes three redundant ordinary indexes. Contact
inquiry searches retain `idx_contacts_calendar_inquiry`, which has the same
three search keys plus the pipeline stage. Page identifiers and user emails
retain their unique indexes. The migration checks keys, ordering, collations,
included columns and constraints before removing anything. It changes no
business records, receipt images, retention periods or access rules.

For an existing production database, run
`node scripts/release-storage-index-consolidation.mjs preflight`, then `apply`.
The release removes indexes individually using the online operation before
recording the migration; it never falls back to blocking table maintenance.
Recheck owner storage health afterwards. Index consolidation reduces recurring
write overhead, but essential message metadata and duplicate-protection keys
still grow with real traffic. Space compaction should remain a supervised,
resource-limited operation rather than another frequent background job.

Migration `202611200002` narrows the completed-event cleanup index to
`received_at`. Long event keys remain unchanged in the inbox and its primary
key; they no longer need another copy in this working index. Cleanup retains
its seven-day policy, 500-row limit, row locking and event-key tie ordering.
The release command `node scripts/release-compact-retention-index.mjs preflight`
checks the live definition and a bounded read sample. `apply` builds the
replacement online with 16 MB maintenance memory and no parallel workers,
checks fresh host capacity, then swaps indexes without rewriting the table.
It verifies unchanged cleanup functions, duplicate protection and read results.

Automatic contact/name reconciliation runs every five minutes, offset from
other periodic imports. This reduces that scheduled worker from 1,440 to 288
invocations per day. It claims at most two Pages, processes Pages serially,
rechecks pressure before each 50-contact write batch, and leaves time to save
checkpoints. Unfinished batches retain their saved historical cursor and retry;
background backfill takes longer. Live webhook intake, the one-minute event
drain, receipt submission and interactive staff sync retain their current timing.

References: [Supabase database and disk size](https://supabase.com/docs/guides/platform/database-size),
[Metrics API](https://supabase.com/docs/guides/observability/metrics),
[Cron](https://supabase.com/docs/guides/cron).

## Draft retention and archive verification

Migration 202612150003 caps new unsubmitted deal evidence at 48 hours.
Submission locks each photo, rejects expired or deleted evidence and restores
the original upload deadline in the submission transaction. This preserves the
existing seven-day maximum from upload. Receipts, previous drafts and earlier
submitted photos keep their existing deadlines. Delivery and supervisor removal
can still retire evidence sooner. Expiry blocks submission immediately. The
photo worker removes expired objects in batches when scheduling is enabled.

Run `node --env-file=.env.local scripts/verify-veo-archive-copies.mjs` with the
trusted CA bundle configured above to verify both private copies of committed
archives. This reads every selected object and uses Storage requests and egress.
An optional integer argument selects archive numbers strictly above that number.
The report compares file sizes, compressed and raw checksums, Page and completion
state, record order and exact replay keys. It rechecks the manifest and object
versions at the end. A restored bucket can have new version identifiers. The
report counts these pairs separately and preserves historical receipts.

Keep large backfills off while capacity is constrained. The current worker selects
completed events after seven days or eligible broadcast copies after six hours, subject to
Page ownership, serialized size, lease, error and export checks. It also checks
for unfinished exports. Moving these rows preserves the replay index and can
increase allocated database bytes initially. Check actual post-run measurements
before increasing the batch count.

## Retired bulk messaging

The detailed report includes campaign relation sizes, active campaigns,
delivery failures and recipient status. It checks for outbound records using
the same Page, campaign and contact. A missing event cannot establish that a
message was never delivered. Never replay a processing row based on age.
The protected counts cover chatbot, team, salary, quota and business tables.

Migration 202612150004 retires five scheduling indexes only. It stops if a
campaign or a recipient is still scheduled, or a same-named index has changed
purpose. It preserves the contact index, historical reads and all rows.
Advertising attribution has separate campaign identifiers. Do not remove
ad-source data as part of outbound messaging retirement.

## Webhook and calendar planning

Run `node --env-file=.env.local scripts/veo-capacity-report.mjs --archive-plan`
with the trusted CA configured above. This is an on-demand read-only scan in one
repeatable-read snapshot. It aggregates physical block ranges to limit the time
spent in each statement. It serializes rows inside PostgreSQL to check the archive
size bound. Do not run it as a health probe or schedule it. Treat any incomplete
result as unusable. Row bytes, serialized bytes, table allocation and recoverable
disk space are separate measurements.

The local production scheduler calls /api/cron/event-archives at minute 17
of each UTC hour. The new deployment accepts VEO_AUTOMATIC_EVENT_ARCHIVE=true
as an event-only server opt-in. Leave the two legacy server switches unset for
this mode. Setting either VEO_HISTORY_TRANSFERS_ENABLED or VEO_EVENT_ARCHIVE_ENABLED
to false stops the scheduled transfer. Older configurations with both set to
true still work. The Head dashboard no longer saves event or calendar history
on the device. The server still verifies both event copies before committing.
Keep a single scheduler. The normal Windows runner must be active and online.
A paused deployment or disabled scheduler has no automatic transfers.

Only completed events meeting the age rule above with known tenancy,
no lease and no error are eligible. The worker requires fresh database and
resource readings, optional work allowed and a database under 400 MB.
Migration 202612150010 checks the reporting hook, coverage for every committed
manifest, private buckets and active exports. Migration 202612150029 admits
one to four batches, reserving two 256 KiB copies for each and rechecking at
staging. A staged retry reserves only the missing copies on the disk and
retains its full daily allowance until 24 hours after commit. The object ceiling
is 650,000,000 bytes. Recent and staged archive pairs have a rolling 24-hour
allowance of 6,000,000 compressed bytes including the reservation. Unknown
object sizes stop work. These internal limits cannot measure organization
billing, egress, logs or third-party usage. Keep checking those separately.

The database lease, full record comparison and verification of both private
copies precede each commit. New commits project report fields in the same
transaction. A retry resumes a staged batch. Pending work, staff handoffs,
payroll, financial records and the calendar stay online. Moving records
can create reusable database pages while allocated bytes increase. Measure
the actual database and stop if it cannot sustain incoming activity.

New workspace exports use the live inbox and verified reporting history.
Already cleared text cannot be recovered. Raw owner archive reads stay
owner-scoped. Removing the browser feature leaves old device files and existing
database records untouched.

## Knowledge search on Core

On 21 December 2026 Core had 504 embeddings on one Page. PostgreSQL chose
exact cosine search for each result limit from 1 through 10. Migration
`202612210002` removed only the unused HNSW index on this measured database.
The installer skips removal on other databases unless the maintenance
transaction explicitly sets `veo.measured_knowledge_plan` to `exact`.
The embeddings, document indexes and search RPC stay unchanged.

Recheck the plan and search latency as the knowledge collection grows,
especially before a bulk document import. To rebuild the original index,
run [the online rebuild](../scripts/sql/restore-knowledge-vector-index.sql)
in autocommit mode. Confirm both validity flags and the cosine operator
class in the final query. A cancelled concurrent build may leave an invalid
index. Inspect its definition and validity before retrying.
