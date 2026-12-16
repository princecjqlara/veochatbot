# VEO history sharding plan

Proposed on 15 December 2026 · Design only · No activation implied

## Decision

Use **directory-based sharding for completed event history**. Each archive batch has exactly one authoritative owner. Core plus one History database separates active and historical data. Horizontal sharding of history starts when H01 and H02 own different subsets of the same history tables. Test both locally before sending data to a hosted destination.

**What counts as sharding.** The owning shard stores the batch's detailed history rows and indexes in its database and the compressed source in its private object store. Normal historical queries read those rows from the owner. Core keeps the placement directory, exact replay keys, manifests, and selected business summaries. After migration and the rollback period, remove redundant detail from Core through a verified retirement process. Keep an independent recoverable backup. Backup copies never participate in normal query routing.

This proposal covers completed archives. The separate [conversation routing rehearsal](veo-conversation-routing.md) distributes new live message bodies by tenant, Page and customer while keeping queue coordination and duplicate protection in Core.

Keep the seven-day outreach decision, chatbot, Jaucian, customer state, inbox processing, access control, teams, payroll, orders, payments, calendar and finance in Core. A webhook or a payment must make **zero History calls**. Keep the current exact event-key replay guard in Core across every shard. Core still needs independent recovery.

```text
Webhook / bot / staff / finance ──> Core ──> transactions and replay protection
                                    │
                       eligible completed events
                                    │
                    assign batch and route history writes
                                    │
                 ┌──────────────────┴──────────────────┐
           History 01                             History 02
       earlier assignments                     new assignments

Owner request ──> Core checks access and locates batch ──> one History shard
              <── Core rechecks access and identity <──── verified record
```

**Example.** A Page has batches A and B on H01. After rotation, its next batch C goes to H02. A late event from last month can land in C. A retry of B still goes to H01. Looking up a message in A touches only H01. The same design works for H03 without resizing a hash ring or redistributing existing records.

| Choice | Consequence for VEO |
| --- | --- |
| Directory per archive batch, recommended | One placement per group of up to 250 events. Keeps a busy Page from being tied to one database forever. |
| One shard per Page | Simple Page reads. One busy Page can fill a shard and require a live move. |
| Calendar year or month | Useful for time filters. Late arrivals and corrections need special routing, and storage use varies by period. |
| Hash each conversation | Spreads simultaneous writes. Breaks existing Page batches and adds coordination to Page exports. Reconsider only if active traffic becomes the measured bottleneck. |

## What the first release can save

The last recorded snapshot at 08:45 Manila on 15 December showed 607,729,331 bytes allocated in PostgreSQL, 402,845 inbox rows, 41,602 archived rows in 245 committed batches, and 2,082 pending rows included in the inbox. Refresh the baseline before a rehearsal. Do not assume consecutive archive numbers or use a maximum ID as evidence of coverage.

A shadow copy increases total storage. The existing gzip objects already live outside PostgreSQL. Copying them to History cannot reclaim the Core inbox heap. The main savings opportunity is still archiving eligible inbox rows and reclaiming space after a successful recovery rehearsal. Moving compact reports or object metadata could yield a smaller incremental saving.

An earlier, different snapshot modeled 416.73 MB after archival and physical compaction, including 73.75 MB in exact keys and indexes and 17.27 MB in compact reports. A denser grouping estimate reached 397.79 MB. Neither is a measurement of sharding. The second scenario leaves only 2.21 MB before VEO's 400 MB automatic-work stop. Do not budget on that margin.

**First decision gate.** Rehearse identical input in isolated copies and compare the following designs.

| Run | Layout | Question |
| --- | --- | --- |
| A | Existing compact archives with both objects on Core | What does ordinary archiving and compaction achieve? |
| B | A plus a verified History shadow | What does migration cost at peak and can we recover? |
| C, recovery comparison only | One private recovery object on Core, one on History, reports in Core | What does relocating a backup alone achieve? |
| D, sharding target | H01 and H02 own disjoint sets of detailed rows and objects, with routing in Core and independent backup | How much Core space does actual ownership transfer save, and what does it cost to query and recover? |

For each run measure Core allocated bytes, reusable pages separately, aggregate database and object bytes across projects, peak temporary disk and WAL, transfer bytes, log bytes, batch throughput, restore duration, and p95 inbox and export times under the same workload. Record baseline and deltas. Never sum reusable space and released space as savings. Compare D directly with A.

Use measured daily growth to estimate days to the internal stop. Proposed target is 30 days of headroom after reserving peak maintenance space. If growth data is missing, report the runway as unknown. If D provides negligible savings for its cost, keep A and stop before live sharding. If Core still grows too fast, investigate its largest remaining relations separately. Adding more History shards cannot remove Core's exact-key growth.

## Placement and expansion

Use existing Core manifests as the authoritative work list. Proposed new structures are private and server-only.

| Location | Proposed data | Required invariant |
| --- | --- | --- |
| Core shard registry | Stable shard ID, expected project identity, server credential alias, schema version, lifecycle, last successful health sample, operator-defined targets and bytes reserved | Unique destination identity, distinct from Core. At most one default writer. |
| Core archive placement | Manifest UUID, shard ID, generation, state, lease expiry, attempt count, next retry, verified destination receipt | One current assignment per manifest. Never copy message bodies, contacts or per-event routing rows here. |
| History batch catalog | Source identity, manifest UUID, tenant, Page, row count, codec, raw and compressed digests, object locator and version | Unique source and manifest. A repeat with different content is a hard stop. |
| History private object store | One immutable gzip object per assignment | Verify by downloading, decoding and matching the original records. |
| History detail tables | Page-scoped reporting fields with occurrence and receipt times, stable ordering keys and coverage receipts, including empty reports | Each record belongs to one batch on its owning shard. Validate against Core before cutover. |

Register a destination with a server-side secret reference. Keep the endpoint allowlist and credentials outside ordinary database rows and browser configuration. Require explicit business control of the destination, private objects, least-privilege worker and reader access, matching identity, compatible schema and an isolated write/read/restore probe. Reject aliases pointing to Core, an existing shard or another environment. A configured backup project is never auto-selected.

**Rotation procedure**

1. Register H02 as standby. Test permissions, schema, recovery, connectivity and available internal headroom. Existing requests continue through H01.
2. Estimate each resource separately using measured growth, verified free capacity, in-flight reservations and a safety margin. Prepare expansion when projected time to the operator's stop falls below the setup lead time plus margin. Treat stale measurements as unavailable for new placements.
3. In one Core transaction lock the routing configuration, switch H01 to draining, activate H02 and increment the routing generation. Assign new work under the same lock and reserve its worst-case bytes. Keep prior assignments pinned.
4. Finish reserved work on H01, reconcile all receipts, then mark it read-only. Verify an old and a new lookup on the same Page. Seal only after there are no unresolved writes.
5. With no healthy destination, pause new transfers, keep data in its current location and alert once per incident. Never provision an account automatically or silently spill to an unrelated project.

Once provisioned and verified, future destinations can rotate automatically under a feature flag. A database going offline does not authorize redirection of existing batches. Moving a committed batch requires a separate copy, full verification, atomic pointer change and retention of the old copy through rollback.

## Transfer protocol

**Pilot only reads committed archives.** Leave the current Core archive worker, its two private copies, replay keys, transactional reports, export guard and cleanup unchanged. Use a separate bounded worker with one batch in flight. Discover committed manifests lacking verified placement by indexed lookup. Reconcile gaps, including out-of-order commits. Never publish a staged archive through the worker's `beforeCommit` callback.

1. Claim a committed manifest and reserve capacity transactionally in Core. Fence stale workers with a lease token and placement generation. Release database locks before network I/O.
2. Verify source copies, tenant, Page, digests, exact event keys, ordinals and count. Handle previously restored object versions through a documented re-verification receipt. Never silently accept a mismatch.
3. Write the immutable object, catalog and queryable history rows under the assigned identity. On timeout, read the destination receipt and object before retrying. Accept an existing object only on exact agreement.
4. Read back and restore the full destination object. Check version stability, both hashes, record identities, Page, count and report parity. A destination receipt alone never grants user access.
5. Recheck the Core lease, assignment, generation and committed manifest. Record a verified candidate in Core and release the reservation. Core remains the owner during the pilot. Reconcile lost acknowledgments by reading Core. Quarantine conflicts and retain all good copies.
6. Compare shadow reads against the original. During the pilot all user-facing reads still use the original path. No deletion or independent orphan cleanup is part of the pilot.

**Cutover for existing history.** After verifying the new reader, independent backup and restore, change the authoritative owner from Core to the assigned shard in a single Core transaction conditional on the expected generation. Route all normal detail reads there. A rollback during the retention window requires revalidating the original and switching the pointer back. After old readers and exports drain and the rollback window closes, recheck ownership and recovery before approved removal of redundant Core detail. Later rollback requires restoration first.

**New history after cutover.** The existing commit and readiness functions require two local buckets and a Core report. Version these contracts before enabling shard writes. Select one shard before writing a new historical batch. Stage the detail rows and object directly there, verify them and the independent backup, then revalidate the source rows, ownership, export guard and lease inside the Core commit. Atomically publish the owner, replay keys and coverage receipt with inbox retirement. Only published batches can appear in history reads. On uncertainty reconcile the commit before retrying. An aborted batch stays invisible. Never hold a transaction open across projects.

Retain current eligibility checks including completed status, no error, no lease, receipt older than seven days, valid tenant and Page, size limits and current export exclusions. Never archive pending or failed jobs merely because they are old. The latest inbound customer message controls follow-up eligibility independently. Restoring or moving history must never trigger a send, extend a window or requeue a webhook.

## Reads, reports and recovery

- Preserve the owner-only raw archive endpoint. Core authorizes tenant, Page and exact key before fetching and rechecks access, manifest, placement generation and ordinal before returning. Use a verified recovery copy if necessary. Return an explicit unavailable response if no copy verifies. Never substitute an empty history.
- During the pilot, retain compact reports, export jobs and demographic evidence in Core. After cutover, queue or pause detail-dependent jobs when a required shard is offline. Keep routine dashboard summaries in Core.
- Before relocating detailed reports, add a versioned reader across live rows and relevant shards. Select only authorized Page batches with overlapping time bounds. Freeze coverage for each export, preserve its receipt-time cutoff and contact filters, and merge by occurrence time and exact event key using the same ordering as Core. Paginate with a stable cursor, bound concurrent reads and count conversations once. Require proofs for empty batches. Missing coverage must block completion. Preserve the demographic worker's source limit and claim checks.
- Keep financial totals authoritative in Core. A missing historical shard must never turn revenue or payroll into zero. Preserve existing access checks for every report. Include all locations in applicable deletion, access revocation and recovery procedures.
- Keep a recoverable encrypted copy of Core's directory, manifests, keys and authorization data. Rehearse restoring Core and losing each shard in isolation. History is not a full backup of Core. Measure recovery time and confirm exact data parity before retiring any copy.
- Aggregate counts and bytes per run. Log error categories and opaque batch IDs only. Avoid per-message logs, content, credentials and customer identifiers. Use bounded retries, backoff and a circuit breaker per destination.

## Delivery gates

| Phase | Work | Pass condition and rollback |
| --- | --- | --- |
| 0. Offline benchmark | Compare A through D with identical input. Simulate one Core and two History destinations. | Publish measured costs, peak space and recovery results. Keep existing layout if the tradeoff fails. |
| 1. Local implementation | Separate History schema and migrations, registry, worker, directory lookup, disabled flags for copy, reads and rotation. | Existing single-database tests still pass without History credentials. Turning flags off restores original behavior. |
| 2. Isolated recovery | Restore full data in an approved isolated environment with outbound delivery disabled. Inject failures and rotate H01 to H02. | Zero missing records, duplicate identities, unauthorized reads, business total changes or sends. Verify restore under peak space needs. |
| 3. Hosted shadow pilot | After destination selection and release approval, copy 1, then 10, then remaining committed batches in bounded runs. | Reconcile every receipt, hash and report. Stop worker on mismatch. Keep both original objects throughout. |
| 4. Read canary | Compare both paths, enable one authorized Page, then expand after parity and latency review. | Switch reads back to Core immediately if errors increase. Verify the fallback while H01 is offline. |
| 5. Ownership cutover | Upgrade commit, readiness, report readers, verification, recovery and cleanup together. Transfer ownership batch by batch. | Require verified recovery and separate approval before retiring redundant Core detail or rewriting the heap. Restore legacy reports and local copies before reverting to legacy code. |
| 6. Steady state | Enable bounded scheduled work only when Core passes all existing gates and sustained throughput exceeds new eligible arrivals. | Disable automatic placement on stale health, growing backlog, unexpected log volume or failed verification. Preserve reads and pinned assignments. |

The last snapshot exceeded the app's 400 MB automatic-work threshold. Do not raise that threshold to make the migration run. Plan any supervised backlog reduction separately with measured peak space, recovery proof and current guards. Deployment, scheduler activation and physical compaction are separate decisions.

### Required test cases

- In the isolated sharding run, prove H01 and H02 each own a nonempty set of batches. Their intersection must be empty and their union must equal the migrated manifest set. Verify every expected key and ordinal, including batches with no reportable messages. Remove the test Core detail after simulated retirement. Trace a lookup to its owner alone and confirm a full export still matches the baseline. Trace a fresh history write to exactly one owner.
- Seven-day boundary, active export, late inbound event, requeued event, empty report, oversize row, unresolved customer errors and an event replayed after rotation.
- Two concurrent claims, simultaneous rotation, expired lease, stale worker, no healthy standby, ambiguous upload, lost Core commit response and process termination after each durable step.
- Damaged gzip, wrong digest, missing object, wrong tenant or Page, revoked owner, duplicate target, incompatible schema and unavailable Core.
- Single-Page export across Core, H01 and H02 with equal timestamps, more than 250 entries, cursor restart, selected contacts, missing shard and late arrivals.
- Compare pending queue checksums, exact keys, report and demographic outputs, chatbot settings, calendar, order/payment totals, payroll and team records before and after. Test all outage paths with outbound delivery disabled.
- Run lint, type checks, archive tests, full application tests, endpoint inventory and isolated production build before release. Benchmark response times and inspect aggregate log volume against the baseline.

## Code touchpoints for implementation

- [Archive worker and owner read path](../src/lib/veo-event-archive-worker.mjs) and [archive codec](../src/lib/veo-event-archive-codec.mjs)
- [Owner endpoint](../src/app/api/workspace/event-archives/route.ts) and [automatic archive gates](../src/app/api/cron/event-archives/route.ts)
- [Current report and export contract](../supabase/migrations/202612150005_veo_history_reporting.sql), [compact report verification](../supabase/migrations/202612150014_veo_compact_history_reports.sql) and [eligibility](../supabase/migrations/202612150015_veo_dense_archive_batches.sql)
- [Readiness checks](../supabase/migrations/202612150010_veo_event_archive_readiness.sql), [baseline verification](../scripts/lib/veo-restored-baseline.mjs) and [recovery notes](restored-database-verification.md)

Put History-only migrations in a separate proposed `supabase-history/migrations/` tree. Keep changes to Core additive and versioned under its existing migration inventory. Update function fingerprints and recovery tools through reviewed releases. Never run Core's full migration set on History.
