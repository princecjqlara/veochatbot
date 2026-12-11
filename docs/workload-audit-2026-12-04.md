# VEO workload audit — December 4, 2026

The database remains on its existing provider. This audit investigates recurring work before choosing a replacement database or increasing capacity. It makes no overall CPU or efficiency percentage claim.

## Evidence and scope

Three hosted PostgreSQL statistics snapshots were collected over 122 seconds in explicit read-only transactions. Each query had a two-second statement deadline and a 200 ms lock deadline. No application job endpoints were invoked by the audit. A subsequent 35-second observation confirmed normal scheduler admission and fresh resource measurements after the scheduler repair.

The first observation found the scheduler paused. Its Vercel CLI access token had expired at the time the jobs stopped; project verification returned HTTP 403. The existing refresh credential successfully renewed the login. The runner was reloaded while idle, retaining its state, fixed target, two-request concurrency bound, duplicate-scheduler verification and item-lease recovery. No Vercel schedules were enabled.

Function-level tracking is disabled on the hosted database, so SQL statement statistics were used instead. Counters were also compared with the December 3 snapshot; their reset timestamp is unchanged. That comparison includes the later period when the worker was paused and covers statements captured in both reports, not every query in the system. One unbounded event-status count reached its two-second deadline and was canceled. The follow-up audit uses a partial-index-compatible count capped at 10,001 instead.

Private evidence:

- `D:\VEO-Production\evidence\minute-workload-20261204020040115\audit.json`
- `D:\VEO-Production\evidence\minute-workload-20261204022014197\audit.json`
- `D:\VEO-Production\evidence\dispatch-selection-benchmark.json`
- `D:\VEO-Production\evidence\minute-workload-summary.json`

## Scheduled calls

The fourteen expressions schedule a nominal 334,800 job calls over 30 days. Seven every-minute jobs contribute 302,400 of those calls. These are schedule opportunities, not measured successful calls: sleeping, backoff, admission failures and overlapping runs change the actual count.

| Job | Current schedule | Recommended treatment |
| --- | --- | --- |
| Receipt photos | Every minute | Keep the independent owner and immediate delivered-photo cleanup. Remove duplicate workspace sweeps. Consider a five-minute recovery sweep after checking expiry access enforcement. |
| Editor dispatch | Every minute | Preserve timely offers and expirations. Cache answer eligibility on input changes and keep canonical checks at offer/acceptance. |
| Incentives | Every minute | Queue was empty during the audit. Wake on durable notice creation, then consider a five-minute recovery check. |
| Database health | Every minute | Keep within the existing three-minute metric freshness requirement. Separate a recorded capacity warning from a failed measurement. |
| Workspace | Every minute | Preserve due deliveries and receipt-source checks. Separate those from already-cadenced salary/planning and directory/budget work. |
| Workspace events | Every minute | Keep recovery while webhook wake is unverified on the live backend. Consider five-minute idle recovery only after durable wake, retry and backlog-drain checks pass. |
| Chatbot | Every minute when enabled | While disabled in workspace mode, recheck every five minutes. Enabled follow-ups retain their minute cadence. |
| Quotas | Every five minutes | Keep bounded dirty-worker queue processing and resource checks. |
| Messaging auto-tag | Every five minutes | Keep bounded reconciliation; use observed change events where available. |
| Inquiry history | Every ten minutes | Keep historical recovery separate from live ingestion and avoid unchanged history reads. |
| Contact profiles | Every ten minutes | Prefer pending/new-contact work and retain periodic recovery. |
| Contact identities | Every fifteen minutes | Retain bounded repair; normal ingestion already captures identity. |
| Meta ads | Every fifteen minutes | Retain periodic metric reconciliation and existing time budgets. |
| Event archives | Hourly, optional | Invoke only when the feature and endpoint are available. Preserve data and committed archive recovery. |

Changing only the disabled-chatbot policy reduces its nominal calls from 43,200 to 8,640 per 30 days: 80% fewer disabled checks, or about 10.3% of all nominal scheduled job calls. This affects function requests, not database CPU for a handler that already returns before SQL.

A conditional plan that also moves receipt-photo, incentive and event recovery checks from one to five minutes would reduce nominal scheduled calls to 196,560, about 41.3% below the original schedule. This is a planning calculation, not a deployed or measured improvement. New-item wakeups, backlog handling, expiry behavior and retries must be verified before changing those schedules.

Preflight also makes one authentication-endpoint request and two Vercel management API requests every thirty seconds while healthy. That can add 86,400 website calls and 172,800 management API calls over 30 continuously running days. A future shared coordinator could reduce this overhead while preserving positive ownership and duplicate-scheduler verification.

## Main SQL findings

In the counter difference since the December 3 audit, editor dispatch ran 263 times at an average 554.29 ms of database execution per call. Salary maintenance ran 25 times at an average 1,846.99 ms. These server execution times do not include network latency or imply the same rate during the paused period.

The hosted salary queue still contained 26 yesterday entries, and its installed maintenance function still lacks the daily checkpoint patch. The previously tested fix exists in the inactive local migration only. Moving to another provider without releasing that fix would retain the repeated reconciliation.

The hosted dispatch queue contained 2,119 waiting records. Its selector calculates canonical answer eligibility across the backlog to rank ten records. A local snapshot experiment used a temporary eligibility cache for 2,114 dispatch entries and preserved the exact first ten IDs and their order. Five alternating trials measured:

| Local selection only | Median execution |
| --- | ---: |
| Existing selector | 106.845 ms |
| Selector using precomputed eligibility | 1.659 ms |

The selection phase was 98.45% faster in this experiment. Building the temporary cache once took 325.18 ms. Production needs change-driven cache updates, a bounded initial backfill and revalidation when making or accepting an offer. Rebuilding the cache on every tick would discard the benefit. The experiment rolled back all temporary data and invoked no dispatch tick or delivery.

The initial observation saw 25 event-ingestion SQL calls while scheduled workers were paused. After recovery, the bounded count found 1,087 non-completed events. This is why recovery work must remain available even when a quiet snapshot makes it look unnecessary.

## Changes made and validation

Loaded into the current scheduler:

- Existing CLI login renewal before its token expires, with shared renewal and fail-closed verification.
- Five-minute rechecks for `workspace_mode` chatbot skips, including responses from the older backend without a Retry-After header.
- One-minute automatic health backoff, including correction of older persisted automatic delays. Known provider cooldowns remain honored.

Prepared and tested in backend source, not deployed to Vercel:

- Global photo-expiry sweeps now have the dedicated receipt-photo worker as their owner. Workspace no longer repeats its two empty scans, while immediate cleanup after a persisted delivery remains. At the nominal minute cadence, this removes up to 86,400 duplicate empty SQL reads per 30 days; it is not a whole-system load reduction.
- The disabled chatbot response explicitly advertises its five-minute recheck with Retry-After.

All 62 focused scheduler, authorization, receipt-delivery and photo-cleanup checks passed. The enabled chatbot test retains minute work; the scheduler simulation makes 12 disabled checks and 60 enabled checks in an hour. The complete source TypeScript check passed. The database provider, live backend deployment and financial rules were not changed by these patches.

The post-repair observation confirms the current scheduler is running with zero Vercel cron definitions, health measurements are fresh, and the hosted database still reports its separate storage-budget warning. Next priorities are a production-safe dispatcher cache, release of the already-tested daily salary checkpoint, and a shared due-work coordinator. Provider selection should follow those workload measurements.
