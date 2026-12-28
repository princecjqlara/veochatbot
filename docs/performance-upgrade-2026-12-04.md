# Performance upgrade: baseline release

Update: the temporary local collector was stopped after the cloud-only requirement. Its evidence is retained. The replacement design and remaining feasibility gates are in [cloud-only-free-tier-plan.md](cloud-only-free-tier-plan.md); the commands below document the earlier collector and are not the target operating architecture.

Status: prerequisite instrumentation implemented; the full architecture upgrade is pending. No application deployment, schema migration, scheduler ownership change or delivery was performed by this release. The approved plan requires baseline observation before implementation of subsequent releases.

## Reconciled state

Read-only production observations at 2026-12-04 09:51–09:53 UTC (17:51–17:53 Manila):

- Vercel production deployment: `dpl_CtVziA2yPZcYhqNtGFPQda28JLGA`, READY. The project response supplies no Git commit SHA, so local HEAD `72a9a6733b6b7c0b9e592f250659a5370fcdc555` is **not** established as the production source. Do not deploy the entire dirty tree.
- Supabase project: `mjuluaqrvbnycisnarzi`. All 211 recorded migration fingerprints match local files, allowing LF/CRLF representations. Four local migration filenames lack ledger receipts. Absence of a receipt does not mean absence of the feature.
- Direct catalog inspection confirms the salary seed checkpoint, patched maintenance body, scheduler work probe and scheduler health snapshot are installed. The earlier audit describing the salary patch as inactive is superseded. These are existing improvements, not savings from this release.
- The Windows scheduler targets `https://veoworkspace2.vercel.app`, reports running, and has a fresh heartbeat. Vercel reports zero cron definitions. cron-job.org ownership has not been established or configured.
- The supplied plan identified 179 changed entries; the initial Git inspection confirmed that dirty state. New work is confined to `scripts/performance/` and this document. Evidence stays in ignored `.vercel/performance-baseline/`.

## Architecture map

```mermaid
flowchart LR
    Users[Browser users] --> Vercel[Vercel frontend and API]
    Hooks[Provider webhooks] --> Vercel
    Windows[Current Windows scheduler] --> Vercel
    Vercel --> Supabase[Supabase database and storage]
    Observer[Read-only baseline collector] --> Supabase
    Observer --> Metadata[Vercel deployment metadata]
    Observer --> Status[Local scheduler status file]
    Observer --> Evidence[Private local aggregate evidence]
    Future[Planned cron-job.org minute tick] -. after release gates .-> Durable[Planned durable scheduler and fenced workers]
    Durable -.-> Supabase
```

The collector is a temporary observation process, not a replacement scheduler. It never invokes cron or delivery routes. Runtime architecture remains unchanged.

## Measurements and bottleneck evidence

The second observation found 2,263 waiting/offered dispatch records, 415 unfinished inbox records, and zero pending source jobs. These counts cap at 10,001; timestamps are minima of the bounded sample, not guaranteed global queue ages if the cap is reached. Dispatch due time alone does not prove canonical eligibility. Unfinished events include delayed/retrying work and require separate failure analysis.

The first storage observation measured 584,062,643 database bytes, 319,938,560 table bytes, 230,154,240 index bytes, and 13,639,680 TOAST/auxiliary bytes. These are physical allocation measures, not logical payload sizes or reclaimable space. Catalog and other database overhead explain why relation subtotals do not equal database allocation.

Successful collection took approximately 2.4–2.5 seconds wall time, including database connection and network time. This is not database CPU time. Queries use read-only transactions, two-second statement deadlines, 200 ms lock deadlines, and bounded outputs. Collection runs every 15 minutes; deployment and migration reconciliation runs every 96 samples. Reports include collector overhead in workload counters.

The previous dispatch experiment (106.845 ms versus 1.659 ms) remains a selection-only local result. It was not rerun here and does not validate change-driven invalidation, production savings or index maintenance cost. No new performance improvement is claimed.

## Workload projections

`summary.json` provides separate fields for proposed scheduled requests, database transactions/statements/execution time, invocations, compute, storage growth, egress, and AI consumption. Unknown measurements are `null`, never zero. The proposed minute schedule yields 43,200 requests per 30 days before retries, webhooks, user traffic and extra processing. Current short counter deltas are provisional linear projections, not monthly usage or bills.

Database interval projections reject missing counters, resets, statement evictions, negative deltas and gaps over 30 minutes. Daily and weekly database coverage flags are distinct. `releaseReady` remains false: elapsed database coverage alone cannot satisfy application telemetry, correctness, isolation, retrieval quality, load testing or representative-traffic review.

Still unavailable: route latency distributions, Vercel invocation/compute/memory/payload telemetry, AI token and embedding usage, cache effectiveness, logical/archive growth, egress and billing rates. These require corresponding exports or scoped application instrumentation before the baseline is considered complete.

## Run and inspect

From the repository root:

```powershell
node scripts/performance/observe.mjs once
node scripts/performance/observe.mjs watch
node scripts/performance/observe.mjs report
node node_modules/vitest/vitest.mjs run scripts/performance/summary.test.mjs --maxWorkers=1 --minWorkers=1
```

`watch` samples for seven days and exits after its last sample. The machine must remain running and connected. There is no claim of reboot recovery or automatic continuation of engineering work. Every sample and summary is written atomically. Only counters, catalog fingerprints, migration names and deployment/scheduler metadata are collected; no query text, message contents, customer identifiers, authorization headers or credentials are written.

An exclusive `collector.lock` prevents overlapping collectors. After an abnormal termination, inspect the recorded PID and command line before removing only that lock. Preserve all sample files. A restart continues using existing evidence; gaps remain visible and prevent uninterrupted coverage from being claimed. Keep distinct baseline campaigns in separate evidence directories if restarting the observation window intentionally.

## Release and rollback runbook

This additive release consists of three files under `scripts/performance/` plus this document. It uses existing project dependencies and local credential/configuration helpers. No migration is needed. Retain the dirty-tree inventory and deployment ID as release evidence; reconstruct a verified production checkout before any application release. Missing migration receipts need feature-level verification, not blind replay.

To roll back observation, stop the process identified by `collector.lock` after verifying its command line is `scripts/performance/observe.mjs watch`. Retain evidence. No production schema, application code, ownership fence or scheduler configuration needs reverting.

Subsequent independently releasable changes remain ordered: dispatch cache and shadow comparisons; durable scheduler/worker checkpoints; reporting and caching; versioned complete knowledge indexing and hybrid retrieval; storage refinements. Each requires its specified correctness/isolation/recovery checks and paired benchmarks. Ownership cutover must use a database fence and verified cron-job.org wakeups before retiring Windows scheduling. Daily canaries and rollback criteria remain mandatory. The collector does not activate any candidate automatically.

## Verification

Five focused tests cover short observations, daily/weekly coverage, missing/reset/evicted/decreasing counters, PostgreSQL never-reset null markers, observation gaps and unavailable projections. Node syntax validation passed. Two real read-only samples completed without errors. No production worker or delivery was invoked by validation.
