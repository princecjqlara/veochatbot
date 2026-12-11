# VEO cloud-only architecture and capacity plan

Revised December 4, 2026. Supersedes the prior implementation plan's laptop-based observation workflow. This is a replacement plan, not a claim that the proposed architecture is deployed or fits the free tiers today.

## Outcome and feasibility

Run the frontend, API and bounded workers on Vercel; keep transactional state and searchable manifests in Supabase PostgreSQL; keep lossless historical payloads in private Supabase Storage; use cron-job.org for scheduled wakeups. Production, monitoring, archives, recovery and scheduled processing must operate with every laptop switched off. No local tunnels, Windows tasks, local archives, always-on servers or extra paid queue/cache services.

Three constraints determine acceptance:

1. Vercel Hobby permits personal, non-commercial use. VEO's business workflows appear commercial, so Hobby eligibility is a blocker unless Vercel confirms eligibility. Code optimization cannot resolve this restriction. Do not call the proposed commercial deployment a compliant zero-cost Vercel deployment. If commercial use is confirmed, the requirements must change: an eligible hosting service or a paid Vercel plan is required. Neither change is authorized by this plan. [Vercel Hobby](https://vercel.com/docs/plans/hobby), [Vercel terms](https://vercel.com/legal/terms).
2. Supabase Free advertises 500 MB database, 1 GB file storage, 5 GB egress and a separate 5 GB cached-egress allowance. Automatic backups are not included. Treat database and object-storage budgets separately; private archive reads must be charged to their actual egress category. [Supabase pricing](https://supabase.com/pricing).
3. All existing information must survive migration and remain accessible. Unlimited new information cannot be retained forever in finite storage. Free-tier feasibility requires measured compression, existing media inventory, index costs, backup requirements and a growth forecast. No permanent deletion or silent truncation is authorized.

Interpretation of “500 MB”: PostgreSQL must stay below its advertised allowance; historical bytes may reside in the separate free Supabase Storage allowance. If 500 MB means all data across both products, this design needs a stricter combined-capacity proof and must not claim to fit yet.

## Architecture

```mermaid
flowchart TD
    Browser[Browser] --> App[Vercel frontend and authorized API]
    Providers[Provider webhooks] --> Inbox[Vercel durable ingestion]
    Cron[cron-job.org: one authenticated POST per minute] --> Tick[Vercel tick: persist wakeup and acknowledge]
    Tick --> Worker[Bounded resumable workers]
    Inbox --> DB[Supabase PostgreSQL: live state, queues, summaries, manifests]
    Inbox --> Worker
    Worker --> DB
    App --> DB
    App --> Archive[Private Supabase Storage: lossless archive segments]
    Worker --> Archive
    DB --> Metrics[Compact cloud telemetry and capacity forecasts]
```

Use the existing Next.js application and PostgREST clients. Keep modules small and lazily load job-specific dependencies. Place supported Vercel compute close to the database. Reuse stateless clients; never retain tenant credentials, authorization decisions or mutable request state across requests. In-memory caches are optional accelerators and may disappear at any time.

## Scheduling without a laptop

- Configure one cron-job.org `POST /api/cron/tick` per minute with a secret authorization header. This produces 43,200 scheduled requests per 30 days before retries and other traffic. cron-job.org supports minute schedules, custom headers and POST; its normal request timeout is 30 seconds. Keep responses small. [cron-job.org FAQ](https://cron-job.org/en/faq/).
- Authenticate first. Atomically record the wakeup and claim due work through a service-role-only RPC, using leases, monotonically increasing fencing tokens and a database ownership epoch. Return 202 only after the durable operation commits; return a retryable failure if it fails. Target acknowledgement p95 below one second.
- Use Vercel's supported background lifecycle for bounded execution. Default worker slices to at most 20 seconds, with per-operation deadlines and a reserved checkpoint margin. A background promise is not a durable queue: unfinished work remains in PostgreSQL and is reclaimed on later ticks. Verify lifecycle support in the deployed framework before cutover.
- Do not directly reuse multi-minute legacy handlers as units. Refactor each into cursor-based batches with durable checkpoints, retry-after handling and canonical checks. Register job classes separately, with due-time scheduling and tenant fairness; avoid a new queue row for every empty minute.
- Begin at one admitted heavy worker globally, with a hard maximum of two only after load validation. Foreground writes and due deliveries take priority over compaction, embeddings and historical reconciliation. Expired tokens cannot commit progress or claim completion.
- Preserve immediate post-ingestion webhook wakeups; ticks recover missed wakeups, retry windows and expired leases. External calls retain idempotency keys and ambiguous-delivery reconciliation where supported. Fencing does not make an upstream non-idempotent send exactly once.
- A read-only health endpoint reports measurement freshness separately from capacity warnings and queue failures. Enable cron-job.org failure notifications and verify actual scheduled requests, not just endpoint reachability.

Vercel currently documents a 300-second Hobby maximum with Fluid Compute, but this design deliberately uses short resumable units. Runtime configuration must be checked; longer allowed duration does not imply enough monthly compute. [Function limits](https://vercel.com/docs/functions/limitations).

## Fit the database before adding expensive structures

The December 4 observation measured 584,062,643 database bytes: approximately 584.1 decimal MB or 557.0 MiB. Table allocation was 319.9 MB, indexes 230.2 MB, and TOAST/auxiliary allocation 13.6 MB; additional database overhead accounts for the remainder. This does not establish the provider's exact current billed measurement. Verify the dashboard's project-wide usage and units before migration. Database size includes indexes and materialized views; WAL and other disk usage are separate concerns. [Supabase size definitions](https://supabase.com/docs/guides/platform/database-size).

Target a maximum working allocation of **400 MB**, leaving at least 100 MB of advertised allowance for growth and safe maintenance. Moving from the observed allocation to this target requires roughly 184 MB of verified reduction, not merely 84 MB to cross the limit.

Proposed engineering envelope—not a measured fit:

| PostgreSQL allocation | Target ceiling |
| --- | ---: |
| Canonical live business data | 220 MB |
| Necessary indexes | 80 MB |
| Compact reports, archive manifests and search metadata | 30 MB |
| Queues, checkpoints, derived caches and aggregate telemetry | 20 MB |
| System/TOAST/bloat allowance | 50 MB |
| Total working target | 400 MB |

Inventory relations and indexes by actual bytes, workload cost, constraints and usage over a representative cycle. Retain primary keys, unique constraints and security-critical access paths. Replace genuinely redundant indexes only after query-plan and write-cost tests. An index unused during a quiet sample is not automatically removable. The 80 MB index envelope is a hypothesis requiring proof.

Use normalized identifiers and typed columns for frequent filters; avoid duplicating the same source JSON in events, history and derived tables. Deduplicate content only within the appropriate tenant/security boundary. Keep dispatch eligibility as small derived rows invalidated transactionally by source changes and time deadlines. Backfill incrementally, compare canonical order, and revalidate on offer and acceptance.

Maintain versioned daily financial summaries through dirty-date queues. Corrected historical records must invalidate affected dates. Existing salary and webhook improvements are already installed and cannot be counted as new savings.

## Preserve historical data outside hot tables

1. Inventory existing cloud and laptop archives, media and backups. Every referenced local-only object must be copied and verified in authorized cloud storage before the laptop can be retired. Existing local archive readers must gain cloud readers before cutover.
2. Package immutable history into tenant-scoped, versioned, losslessly compressed segments, initially targeting 1–4 MB compressed objects. Use existing supported codecs; benchmark CPU, compression and restore latency. Do not choose maximum compression if it makes workers slow or exceeds memory budgets.
3. Keep small PostgreSQL manifests containing object key, tenant, schema version, record/key ranges, time range, counts, checksum and committed state. Add searchable summaries only where needed; account for manifest and index growth.
4. Upload privately, download and verify checksums/counts, validate complete replay, then atomically publish the manifest. Repeated processing must converge to the same committed archive. Readers authorize every request and transparently merge live and archived results.
5. Hot-copy retirement requires a separately reviewed migration with verified cloud recovery copies and rollback readers. This plan does not authorize permanent loss of source information. Avoid mass table rewrites or full compaction without demonstrated temporary headroom. Ordinary vacuum does not promise immediate physical shrinkage.

All objects—including existing media, migration duplicates, archives and recovery copies—must fit an **800 MB working target inside the advertised 1 GB storage allowance**. Measure this before archiving. Do not assume the allowance is empty or that compressible text predicts media compression.

A second copy in the same Supabase project can help repair application mistakes but is not independent disaster recovery. With only these three services and no paid storage, independent backup feasibility remains unresolved. Do not remove the last recoverable copy to meet a quota. If complete cloud preservation and recovery cannot fit, report the exact deficit and block migration instead of silently deleting data.

## Fast application and complete retrieval

- Paginate by stable indexed cursors, with precise column projections and bounded transport pages. Pagination must not limit complete exports or historical access. Large exports become resumable cloud jobs with progress and expiry policies for regenerable outputs.
- Batch related authorized reads into scoped RPCs. Prefer precomputed report rows and selective indexes over repeated whole-history reconstruction. Analyze expensive SQL by total workload cost, buffer reads and locking, not isolated latency alone.
- Share browser requests across components and tabs. Pause unnecessary hidden-tab polling, use conditional responses, and preserve the current visible-data freshness requirement. Private data uses private/no-store response controls, never public CDN caching.
- Use small, size-bounded, authorization-aware caches keyed by tenant, access version, filters and data revision. Reauthorize every read. Cache misses and instance restarts must preserve correctness; avoid database caching that costs more than the work saved.
- Index documents asynchronously by version. Preserve complete sources in Storage, checkpoint every completed embedding batch, reuse embeddings by tenant/content hash/model/dimensions/preprocessing version, and publish only complete versions.
- Start with lexical search plus selective exact vector search when it fits measured CPU/storage budgets. Add approximate indexes only after quality and space tests justify them. Do not lower embedding dimensions or change models without quality evidence. For scale context, 10,000 vectors at 1,536 float32 dimensions alone contain about 61.4 MB of numeric values before row/index overhead.
- Preserve citations and source provenance. Progressive retrieval must expose continuation; exhaustive work traverses all relevant partitions, including archived sections, and shows incomplete status when unfinished. Never conceal a ten-result or 100-chunk ceiling.
- AI provider usage is separate from free hosting. No claim of free tokens or embeddings is made. Budget exhaustion queues work visibly rather than silently reducing content coverage or changing models.

## Cloud-only observation and resource budgets

Replace the local observer with bounded cloud aggregate instrumentation. Piggyback metric flushing and periodic database snapshots onto existing work/ticks; do not create one telemetry invocation per event. Store histogram buckets and counters, not customer payloads. Maintain compact daily aggregates and archive historical aggregates losslessly within the object budget.

Track route latency, active CPU, memory duration, payload bytes, DB round trips/time, queue age, lease recovery, provider throttling, cache reuse, embeddings/tokens, relation/index/object bytes and daily growth. Use provider usage reports to validate local counters; unknown metrics remain unknown. Collect 24 hours and a representative seven-day cycle with no laptop process required.

Vercel Hobby currently lists one million function invocations, four active CPU-hours and 360 GB-hours of provisioned memory. Verify the project's billing mode and all other applicable caps. Aim below 70% of each applicable limit, rather than optimizing invocation count alone. [Hobby allowances](https://vercel.com/docs/plans/hobby).

Budget examples, not workload predictions:

- 43,200 ticks averaging 50 ms active CPU consume 0.6 CPU-hours per 30 days. At 500 ms they consume 6 CPU-hours, exceeding the listed four-hour allowance before user traffic.
- 43,200 invocations holding 1 GB for 20 seconds consume 240 GB-hours before shared-instance accounting and other workloads. Short acknowledgements do not make background work free.
- A 5 GB egress budget averages only about 167 MB/day over 30 days. Archives, API responses, exports and backups must all enter the appropriate transfer forecast.
- Storage runway is `(working cap - current allocation) / measured net daily growth`. Track PostgreSQL and Storage independently, including manifest/index growth, backups and temporary overlap. Zero/negative growth requires a confidence interval, not an infinite-capacity claim.

At the 400 MB database working target, prioritize space review and archive admission. At 450 MB, stop nonessential derived-data growth and historical indexing; at 475 MB, protect the remaining ingestion/recovery reserve and raise a visible capacity incident. These are intervention thresholds, not permission to drop data. If durable ingestion cannot succeed, do not acknowledge it as saved; use provider retry/reconciliation where available and expose coverage risk.

## Measurable speed and correctness gates

Targets below are engineering acceptance goals, not guarantees for shared free compute:

| Operation | Initial target |
| --- | --- |
| Durable webhook/tick acknowledgement | p95 under 1 second |
| Common warm dashboard/API read | p95 under 500 ms at the server boundary |
| Indexed queue selection | p95 under 50 ms database execution |
| Typical selective database read | p95 under 100 ms database execution |
| Worker slice | At most 20 seconds including checkpoint margin |
| Visible-data freshness | No regression from measured current behavior |

Measure cold starts separately; measure browser end-to-end latency in the users' region. Test observed peak, twice peak and a brief five-times-peak burst in an isolated cloud environment. Bound test budgets; do not load-test production. Acceptance requires stable queue drainage and a measured burst-recovery time, no correctness/isolation regression, and projected resource usage with headroom. If an allowed cloud test environment cannot be provisioned within quota, flag that validation gap.

Required tests include duplicate ticks, outage recovery, lease expiry, stale fencing tokens, provider ambiguity, correction-driven report updates, cache revocation, tenant isolation, complete pagination/exports, archive round trips, large-document completion and multilingual/exhaustive retrieval. Repeat paired performance trials and include maintenance, invalidation, network and storage costs.

## Delivery sequence and rollback

1. **Feasibility and cloud telemetry:** resolve Hobby eligibility; inventory every local/cloud dependency; establish production source identity; measure all storage and quota categories; deploy minimal cloud counters. The prior temporary local collector has been stopped and its evidence retained.
2. **Space proof and fast reads:** demonstrate the 400 MB database/800 MB object working envelope using representative cloud tests, validated deduplication, archive readers and index candidates. Do not assume deletions shrink allocation or temporarily duplicate the full database on a nearly full project.
3. **Durable scheduling:** add queue/lease/fencing RPCs and resumable worker adapters behind flags. Keep immediate webhook behavior. Verify cron-job.org scheduled calls, duplicate protection and recovery.
4. **Ownership cutover:** fence the old scheduler in PostgreSQL, drain or expire old leases, activate cloud ownership and verify due work. Then disable the Windows scheduler. Exercise at least one full daily cycle with laptops off. Rollback selects compatible prior cloud code and checkpoints; it must not require a laptop.
5. **Reports, caches and knowledge:** release independently with canonical comparisons, completeness/quality tests and budget gates. Keep prior schemas/readers until rollback is verified.
6. **Final acceptance:** supply cloud-only architecture map, complete data/restore manifest, seven-day usage evidence, growth/runway forecast, load results, measured latency and a laptop-off recovery test. Declare free-tier compatibility only when both provider eligibility and measured resource limits pass.

No production cutover, data migration or plan downgrade is performed merely by writing this revision. Existing delivery scheduling remains active until the replacement is proven. No automatic paid upgrades, model downgrades, silent data deletion or claims of unlimited storage.
