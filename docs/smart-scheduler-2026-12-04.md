# Shared scheduling and queue admission

The fourteen business workers remain independent. Their external requests are now coalesced into batches of at most two, and one shared queue snapshot suppresses empty work. The database provider and existing business queues remain in place.

Activated on December 4, 2026 at `https://veoworkspace2.vercel.app`, deployment `dpl_E4HrH88jiapNofWCiLxTGQa2iwac`. All 895 cloud regression tests, TypeScript checks and the production build passed. Public checks confirmed normal homepage/auth availability, authorization on the coordinator and rejection of an empty batch. Vercel cron definitions remain empty.

The existing Windows task owns the runner again. Its launcher now gives Node its own hidden process and keeps stdout/stderr in the private runtime directory; the inherited-console launch did not become responsive after the initial reload. Saved job state was retained. A subsequent observation from 03:50:31 to 03:52:42 UTC recorded nine admitted jobs through five HTTP requests, fresh health snapshots and successful event recovery. Empty incentive/photo queues and the disabled chatbot were not invoked. This short observation proves activation, not a monthly usage rate.

## What changed

- The scheduler shares successful website, domain ownership and duplicate-scheduler verification for five minutes. A failed refresh closes admission; expired positive results are not reused. Local stop/configuration checks remain every five seconds. Changes made in Vercel can therefore take up to five minutes to be detected.
- `GET /api/cron/coordinator` is an authenticated, read-only capability probe. Once positively verified, `POST` calls the fixed job handlers directly inside one function invocation. It accepts at most two unique fixed paths and streams each result separately. It does not make an HTTP request to each cron endpoint.
- Both local admissions are durably saved before the batch is sent. The engine still allows only two active jobs, keeps separate run IDs/results/backoff, and releases a completed job's slot without waiting for its sibling.
- An uncertain POST is not immediately replayed through individual endpoints. Completed streamed results remain completed; missing results use normal recovery. Existing item leases and delivery checkpoints remain authoritative.
- Database health reuses its existing request to collect `veo_scheduler_work()`. This small, service-only SQL function reads whether incentive notices, photo cleanup or event recovery have work due. It does not count whole queues, claim items or change business data.
- Fresh empty hints suppress those job requests. The disabled chatbot flag is also included. New work is discovered at the next health check; durable webhook arrivals additionally wake event processing in their existing invocation. Due deliveries, editor dispatch and the other workers retain their schedules.
- Hints expire after 75 seconds. Missing, malformed or failed probes restore normal polling. A missing health response cannot indefinitely suppress recovery.
- The coordinator applies database recovery mode and temporary background pauses separately to each job, retaining the receipt-photo pause exception.
- The health response reports a successfully recorded measurement separately from a storage warning. A recorded capacity warning no longer falsely signals that monitoring itself failed.

The already-prepared webhook wake and duplicate workspace photo-scan removal are included in the backend release. Global expiry has the dedicated receipt-photo owner; immediate cleanup after committed delivery remains.

## Request model

`node scripts/simulate-smart-cron.mjs` simulates a full UTC day using the actual manifest, engine, transport and a virtual clock. It makes no real requests and invokes no business handler.

| Scenario | Job HTTP requests per 30 modeled days |
| --- | ---: |
| Original separate schedule | 334,800 |
| Previous disabled-chatbot optimization | 300,240 |
| Shared batching; event backlog continuously ready; incentive/photo queues empty; chatbot disabled | 114,510 |
| Shared batching; all three probed queues empty; chatbot disabled | 90,720 |

The new model gives 65.8–72.9% fewer job requests than the original schedule, or 61.9–69.8% fewer than the previous 300,240 estimate. It assumes quick successful handlers, continuously running scheduling and the stated queue conditions. Real work, retries, slow siblings and timeouts affect batching. This is not a measurement of production CPU, storage, total website traffic or cost.

Successful verification also changes from approximately 259,200 outgoing requests per 30 days to 25,920: website probes 86,400 to 8,640, and Vercel management calls 172,800 to 17,280. If coordinator capability is missing, one extra fallback website probe is needed per verification cycle. Failed checks retain a one-minute retry.

The runner's status includes `transport.requests`, `batchedRequests`, `batchedJobs` and `standaloneRequests` since its last start. Use those counters and server usage measurements for the live result. They exclude preflight, user traffic, incoming webhooks and downstream integrations.

## Evidence and release

- `.vercel/smart-cron-tests.json`: focused protocol, queue probe, authorization, recovery, stream interruption and scheduling checks.
- `.vercel/smart-cron-regression.log`: broader regression run.
- `.vercel/smart-cron-simulation.json`: reproducible request model.
- `.vercel/smart-cron/preflight.json`, `apply.json`, `verify.json`: hosted read-only probe installation and authority checks.
- `D:\VEO-Production\evidence\smart-cron-release.json`: final activation and observation receipt.

Hosted preflight created the function in a transaction and rolled it back, then verified restoration. The later installation commits only this read-only function and its service-only permissions. The hosted warm probe measured approximately 2.3 ms of database execution; network time is additional.

Build the production candidate with automatic domain promotion disabled, require the repository's regression/type/build pipeline to pass, inspect the source manifest, then promote and reload the existing runner while idle. Do not create a second scheduler or enable Vercel cron definitions.

For rollback, set `VEO_CRON_COORDINATOR_ENABLED=false` in the deployment and redeploy, or restore the previous production deployment. At the next positive capability check, a verified 404 switches the runner back to individual endpoints. A failed/uncertain batch itself never triggers this fallback. Removing the queue probe also safely restores normal polling for those queues. Preserve state files and credentials.

## Research behind the design

The transactional outbox pattern keeps durable work separate from the signal that wakes its consumer; a missed signal must not lose the work. See [AWS transactional outbox guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html). VEO already has durable event and delivery queues, so this release reuses them rather than duplicating their contents in another service.

[Supabase database webhooks](https://supabase.com/docs/guides/database/webhooks) can notify an external worker asynchronously after table changes. They are a possible future wake source for additional queues; this release does not send an extra webhook for every inserted row.

[PostgreSQL LISTEN](https://www.postgresql.org/docs/current/sql-listen.html) is session scoped, and [NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html) is transaction aware. A persistent listener would require an always-running process and durable catch-up on reconnect. This release therefore keeps existing HTTP webhook wakes and bounded recovery instead of depending on an open laptop listener.

[Vercel waitUntil](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package#waituntil) retains post-response work only within the invocation's duration. It is a wake mechanism, not a durable queue. Scheduled recovery remains available.

The next SQL workload reductions are change-driven dispatch eligibility caching and the previously tested daily salary checkpoint. Batching alone does not remove the cost of an eligibility calculation or financial reconciliation.
