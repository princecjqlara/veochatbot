# Moving VEO to three equal databases

The application still depends on Database 1. The [daily placement task](three-peer-automation.md) checks the prepared private slot lists on all three peers. No application migration runs on deployment. Never use the simulated map for live requests.

## How a request should work

One contact owns one conversation on one peer. The server resolves the tenant, internal Page UUID and exact sender string using the existing SQL-compatible hash and a locally loaded map of 1,024 slots. All three peers can own any slot. Keep the contact, calendar, message payloads, jobs, deals, payments, Studio project and delivery records on its owner. A contact-ID-only request needs a lookup distributed by contact UUID. An unrelated peer outage must not change the owner. Check permissions before returning data.

The existing map covers historical storage. Changing a destination in that map does not move a contact, change its foreign keys or switch the live inbox. The new map needs a generation per slot, a retirement plan for existing pins and verification against immutable historical receipts. Publish the approved map with the release and replicate only the small versioned routing metadata. Keep secrets server-side.

| Scope | Unit that stays together | How to handle work that crosses peers |
| --- | --- | --- |
| Contact | Tenant, Page, sender | Keep one active writer and the complete business transaction on its owner. Use an outbox for external sends. |
| Page | Internal Page ID | Own Page settings and sync leases once. Resolve Page access before contact writes. |
| Knowledge | Document ID | Keep each document with all its chunks. Authorize by Page, then merge scoped search results across owners. |
| Staff | User ID | Keep attendance and quota records by account. Reconcile payroll only with all required facts at one cutoff. Placement does not balance staff assignments. |
| Audit and replay | Audit ID or exact event key | Keep one authoritative entry per key. Preserve retention, access and chronological retrieval. |
| Cross-contact uniqueness | Exact constrained key | Reserve each Page and message ID or normalized payment reference on its deterministic owner. Bind the reservation to one operation and intent. Confirm after durable commit. Uncertain operations stay pending for reconciliation. |
| System jobs | Immutable job or scope key | One owner per job. Never start three copies of a scheduled task. Bound connection and execution budgets across the whole application. |

The candidate uses separate slot maps for contacts, documents, Pages, staff, audit and event keys. The latter five are estimates for the tables explicitly listed in `scripts/three-peer/support.mjs`. They use the high ten bits of SHA-256 over the UTF-8 string `veo/keys/v1/<scope>/<PostgreSQL key text>`. Before implementation, verify global key scope and preserve all Page and tenant checks. For independently assigned maps, extend the prototype lease key with the namespace. The current SQL prototype tests one map only. Include reservation records whenever their key slots move.

## What to build and verify before switching production

1. **Prepare matching databases.** Recreate necessary app tables, keys, grants, functions and guards in isolated PostgreSQL databases. Keep all cron jobs, network triggers, storage deletions and deliveries off. Reconcile provider-specific differences and archive formats explicitly. Do not run the full historical migration chain blindly.
2. **Remove single-database dependencies.** Bind server clients to verified peer identity. Enforce access locally with current, revocable scopes. Apply the ownership check inside every transaction including RPCs, workers and nested writes. Add an operation registry for globally unique request IDs. Complete the [dependency checklist](three-peer-dependencies.md) and simulate concurrent sessions, revoked users and lost acknowledgements.
3. **Verify read results.** Reconcile per-Page and Manila-day calendars, permissions, evidence, commissions and payroll against the current application at a shared cutoff. Fail closed on missing financial partitions. Measure live query costs, storage overhead and available space. Resolve unkeyed rows and any ambiguous pins. Validate an independent backup restore.
4. **Switch one low-activity slot.** Capture changes since a recorded source watermark. Stage missing data with no external side effects. Drain old leases, fence the old writer, apply the final changes and compare every key, value, object and monetary total. Publish the new generation and activate only after both sides agree. Resume by transfer ID after interruption. A stale client must refresh its map or return a retryable error.
5. **Verify before removing any old rows.** Check actual reads, deliveries and accounting again, wait for old readers and prove recovery. Retire only exact, individually verified old copies. Before activation a failed transfer can discard staging. After activation first fence and reconcile new writes before reversing the move. Never delete an index or a ledger because a remote payload or cache shares its ID.
6. **Expand in bounded batches.** Recheck capacity and actual query load after each batch. Delay a batch if it would fill a peer. Retire the old routing path only after every caller and pinned record is reconciled. Rebalance intentionally when sustained measured skew justifies a move. Do not regenerate a live map on every new message.

## Operator checks

Run inside the app checkout with Node 22.14 or compatible, installed dependencies and the existing trusted database CA. Database URLs stay on the maintenance host. The first two commands use read-only transactions. The proposal and tests run locally.

```powershell
node --env-file=.env.local scripts/three-peer/inspect.mjs
node --env-file=.env.local scripts/three-peer/measure.mjs
node scripts/three-peer/project.mjs
node node_modules/vitest/vitest.mjs run --maxWorkers=1 scripts/three-peer scripts/contact-shards src/lib/__tests__/veo-customer-shards.test.ts src/lib/__tests__/veo-shard-history.test.ts
```

Inspection compares hashed object names and definitions in public, app_private and veo_routing. Review intentional differences separately. Measurement expects the original guarded maintenance state and verified archive batches. Snapshots are consistent per database, with no synchronized cross-database cutoff. The ignored files `.vercel/three-peer-load.json` and `.vercel/three-peer-proposal.json` hold aggregate inputs and a simulation only. Check timestamps after every run. The simulator has no activation mode.

The planner estimates bytes per row using allocated table and index sizes and apportions archive storage once. It optimizes squared shares with weights of four for allocated bytes, two for recent calendar activity and one for each count. It tries swaps to retain old routes while keeping balanced workloads. It does not measure exact per-contact byte sizes or predict CPU use. Remaining bytes include provider overhead, free space and tables without an implemented placement rule. The `bytes` scenario assumes equal distribution of the remainder. Use `bytesIfResidualStays` to see the impact of retaining it where it is today.

SQLite fixtures reproduce the measured per-slot counts for contacts, calendar entries, linked bodies, orders and payments. They invent the identities and relationships. PGlite tests exercise the existing hash, a transaction guard, reservations and transfer restarts between committed steps on three distinct instances. These tests do not establish live data equality, concurrent PostgreSQL behavior, crash recovery after disk loss or compatibility with all production permissions.
