# VEO database and backend on this laptop

The public address remains **https://veoworkspace2.vercel.app**. Vercel hosts the frontend pages and assets. This Windows laptop runs authentication, all API handlers, Facebook webhooks, background jobs, PostgreSQL, private PostgREST, private files and realtime under **D:\VEO-Production**. The isolated pilot under D:\VEO-Local-Test is separate and is stopped.

The target request flow is browser → Vercel frontend; `/api/...` → protected HTTPS connection → laptop backend. Page and `/_next/static/...` requests stay on Vercel. Authentication and file URLs use the same public domain. The API routing rules preserve the public host, cookies and raw webhook bodies, and inject a private origin key at Vercel. Database credentials stay on the laptop. Vercel may render a dynamic frontend page; business logic and data access run on the laptop.

## Frontend preparation

The frontend package excludes `src/app/api`, middleware, pilot pages, tests and environment files. Its build enables the local-backend browser adapter for files and live updates. The preparation creates a fresh directory without changing the live Vercel project or its existing environment.

~~~powershell
node scripts/laptop-production/prepare.mjs
node scripts/laptop-production/frontend.mjs prepare
node scripts/laptop-production/frontend.mjs build
~~~

The latest package location is recorded in `D:\VEO-Production\frontend-package.json`. The local build uses only OS environment variables and public frontend configuration. After a stable HTTPS origin is verified, run `vercel build` in that package and then `node scripts/laptop-production/frontend.mjs attach` from this repository to prepend the API routes to the actual Vercel build output. Inspect that combined output before deploying it as a prebuilt deployment. Do not deploy the routing template by itself: it contains no frontend. The old `vercel-edge` standalone proxy preparation is superseded.

Before deploying the frontend, remove the former backend credentials from this Vercel project's build/runtime environment after recording a private rollback copy. Keep only the public frontend configuration and the edge origin key. The current production environment remains unchanged during preparation.

The December 3 frontend build from the working tree passed compilation and TypeScript checks with 25 application routes and zero API handlers. A scan of 187 build artifacts found no private credentials. Local HTTP checks returned 200 for the home page, dashboard, a dynamic contact page and a JavaScript asset, and 404 for authentication/workspace API paths and the pilot page. All 16 focused routing and frontend-boundary tests passed. This verifies the separate frontend locally; combined public routing remains pending. Evidence: `evidence/frontend-build.json` and `evidence/frontend-smoke.json`.

## Verified local migration

On December 3, 2026:

- Installed PostgreSQL 17.12 from the official Windows binary archive and verified its published SHA-256. The local pgvector 0.8.2 extension passes its vector operation check. PostgREST is 16.6.
- Captured a consistent VEO source dump of 104,511,923 bytes. The source database was not changed by the dump. Its existing health monitor was invoked once to refresh real capacity measurements.
- Restored and reconciled all **189 tables and 1,011,599 records**, including ten sequence positions. Per-table row counts and order-independent SHA-256 checksums match the source dump before local runtime adaptations.
- Copied all **264 private objects**, totaling **15,113,945 bytes**, checked their sizes, versions and hashes, and created an additional local copy. All 104 committed event archives restore from both copies and contain 14,723 records.
- Built the application successfully with a separate .next-laptop-production output directory. A scan of all 68 public artifacts found no private credentials.
- Passed the local acceptance checks for original Owner identity and permissions, all 15 Pages, anonymous/unknown-account rejection, transaction rollback, webhook verification and signed empty delivery, receipt review reads, original signed photo retrieval, invalid/private file denial, two authenticated live streams, local storage health and disabled pilot routes.
- Passed 67 focused adapter, storage, scheduler, gateway and outbound-guard regression tests. A clean staged checkout also passed TypeScript checks.
- Restarted the local service and repeated application acceptance; all 59 original accounts, 15 Pages and 264 file records remained present.

Private evidence is under D:\VEO-Production\evidence. The current runtime is in **migration** phase and has no application scheduler. External integrations are blocked in its Node processes. The live Vercel website continues using its existing backend until cutover; the local database is a verified snapshot, not a continuously synchronized replica.

## Runtime

| Component | Loopback address |
| --- | --- |
| Application | http://127.0.0.1:3220 |
| Protected tunnel gateway | http://127.0.0.1:3221 |
| PostgreSQL | 127.0.0.1:55450 |
| Private PostgREST | http://127.0.0.1:54341 |
| Private file/realtime service | http://127.0.0.1:54342 |

Run these from the maintained repository:

~~~powershell
node scripts/laptop-production/control.mjs status
node scripts/laptop-production/control.mjs stop
node scripts/laptop-production/control.mjs start
node scripts/laptop-production/acceptance.mjs
node scripts/laptop-production/restart-test.mjs
node --max-old-space-size=512 scripts/laptop-production/backup-restore.mjs
~~~

Acceptance and restart rehearsals are restricted to migration phase. They do not send customer events. The original account hashes and signing secrets are retained. No pilot demo accounts are promoted.

Only the Next.js application is a gateway upstream. The gateway requires a private origin key, fixes the public host, preserves cookies and raw webhook bytes, blocks cron/pilot routes, bounds uploads at 64 MiB, and streams responses with a 110-second lifetime. PostgreSQL, PostgREST and service control ports remain private. Public file routes accept only signed read/upload capabilities; no browser receives database administrator access.

The production adapter uses a separate short-lived service JWT and database instance marker. It refuses hosted-database fallback. In migration phase it also blocks external Facebook, Telegram and model requests. Production mode permits integrations but still blocks connections to the former hosted database.

Database health uses measured local disk, memory and CPU. The local database budget is 100 GiB with 10 GiB disk reserve, independent of the former provider's 500 MB application budget. It remains bounded by real hardware capacity. Local maintenance updates monitoring without deleting completed event payloads or business data. Archive movement remains disabled during migration.

## Backup and restore rehearsal

The full local rehearsal passed on December 3. A consistent local dump restored into a new, separately named database with **190 tables, 1,011,600 records and ten sequence positions** matching the backup's counts and checksums. The additional table and record are the local backend identity marker. All **264 files** restored with matching SHA-256 hashes. Anonymous schema access is revoked through both explicit grants and the inherited `PUBLIC` role; the service and listener retain their required access. Local application acceptance passed after this permission change. Restored role boundaries and vector operations also passed.

`backup-restore.mjs` only runs against an identified local migration runtime. It exports a database snapshot, holds a storage metadata lock while copying files, backs up private configuration and application environment, and checks every restored row, file and sequence. It retains the separate restore database and its evidence for review; it does not replace the application database or access the hosted source. Physical identifier rebinding is checked in a transaction on the restored copy and rolled back. Starting a complete recovered public runtime remains a separate acceptance step.

The verified bundle is under `D:\VEO-Production\backups\restore-rehearsal-20261203123922877`; its summary is `evidence/backup-restore.json`. Configuration contains private credentials and must remain protected. C: and D: are partitions on the same NVMe drive, and no external drive is currently connected. This local bundle is a recovery rehearsal, not an off-device backup. An external drive or another computer is still required before production cutover.

## Public connection and final cutover

### Workload reductions verified on December 3

The local backend now includes these changes:

- A signed Facebook webhook wakes a bounded event worker after the events are saved. Concurrent deliveries share one wake task in the process, and the existing database lease coordinates separate workers. The independent scheduled worker handles retries, restarts and remaining backlog. Set `VEO_WEBHOOK_WAKE_ENABLED=false` to retain scheduled processing alone.
- The general workspace job no longer repeats the dedicated event worker's queue drain.
- Salary maintenance seeds yesterday once per worker instead of adding the same day back on every tick. Existing correction triggers, queue draining and financial rules remain in place. Six SQL checks cover all 36 workers, later corrections, day rollover, transaction rollback, authority preservation and checkpoint cleanup on account removal. The migration was applied only to the identified local database, with its original function definition retained under the private backup directory.
- Live stream keepalives are comments rather than refresh events. Authenticated notifications still refresh the screens. Contacts use a five-minute fallback; the local pipeline also subscribes to notifications and uses a five-minute polling interval. Reconnection and visibility recovery remain enabled.
- Matching health and pipeline consumers share an in-flight request and timer within the same browser tab, scoped by account, role and filters. A ten-widget check makes one health request per interval. This does not establish a percentage reduction for the whole system.
- The database health job reports successful monitoring separately from a capacity warning. Its automatic failure backoff is capped at one minute, while explicit provider retry delays are still honored.

The updated local application passed compilation, TypeScript validation, restart and acceptance checks. All 59 original accounts, 15 Pages and 264 file records remained present. Two authenticated streams received real invalidations, and their idle keepalives caused no screen refresh. All 841 application regression checks passed before the final checkpoint lifecycle refinement; the revised six-case SQL suite and 30 focused backend/routing checks also passed. Public artifact scanning found no private credentials.

The updated separate frontend also passed compilation, TypeScript and HTTP checks: 25 UI routes, zero API handlers, and 187 scanned artifacts with no private credentials. Its home page, dashboard, dynamic contact page and JavaScript asset returned 200; authentication/workspace API paths and the pilot page returned 404. Run `npm run production:frontend:prepare`, `npm run production:frontend:build` and `npm run production:frontend:smoke` to prepare and check a fresh package. These commands do not deploy it.

A fresh backup restored into a separate database with **191 tables, 1,011,637 records, ten sequence positions and 264 files**, with no checksum differences. The extra table holds daily salary checkpoints. The bundle is `D:\VEO-Production\backups\restore-rehearsal-20261203144504699`. It is on the same physical drive and still requires an off-device copy.

Use `npm run production:status` for the local supervisor and `npm run production:readiness` for a local-only report of verified evidence and remaining cutover work. The existing `scripts/local-cron/runner.mjs` is the selected worker owner for cutover; its current live target remains unchanged during migration. After the final capture and public checks, its target changes to loopback. The older prepared laptop scheduler stays disabled.

These changes do not switch the live database or remove customer history. The local copy remains a snapshot; final capture with source writers stopped is required before activating it. PostgreSQL and private files replace the hosted database/storage in the prepared runtime. The existing Supabase client package is retained as a transport adapter to local PostgREST; it does not require the Supabase hosted service in local mode.

Vercel needs a stable, reachable HTTPS origin to forward traffic to this laptop. The vercel.app hostname stays unchanged. The origin hostname is only the connection behind Vercel.

The existing ngrok endpoint can establish that connection, but its free plan has request and transfer allowances. Cloudflare Tunnel is another option and requires a domain in a Cloudflare account for a stable public hostname. A free domain delegated to Cloudflare can serve as the origin name. Self-hosted frp/rathole remove a tunnel provider's metering but require a reachable server with a public IP. No repository removes Vercel's quotas while requests still pass through Vercel.

Read-only inspection identified a PLDT Huawei HG8145X6 router at `https://192.168.1.1`. Its status page requires login. Traceroute includes a `100.64.0.0/10` shared-address hop, which suggests carrier NAT; the router's Internet/WAN IPv4 address is still required to confirm whether inbound IPv4 is available. [RFC 6598](https://www.rfc-editor.org/rfc/rfc6598.html) defines this shared range. UPnP did not expose a WAN address. No router mappings or firewall rules were changed, and the current Windows process is not elevated.

A synthetic Vercel preview tested external rewrites without customer data. The IPv4 control returned HTTP 204. An IPv6-only Google origin returned HTTP 502 with `DNS_HOSTNAME_EMPTY`, while local DNS resolved its AAAA address and no IPv4 address. This does not establish a usable IPv6-only path from Vercel to the laptop. The production alias was not changed. Evidence: `evidence/direct-network.json` and `evidence/ipv6-origin-probe.json`; [Vercel's DNS error explanation](https://vercel.com/docs/errors/dns_hostname_empty).

Before switching:

1. Establish the chosen stable HTTPS connection to the protected gateway and test Vercel forwarding, cookies, signed uploads, webhook bytes and reconnecting streams with the real application.
2. Freeze source writers and its worker owner for a final consistent database/file capture. Restore that fresh snapshot into a separate local target and reconcile it again. The old source stays intact. The present snapshot must not be used as if it contains writes received after capture.
3. Copy the verified backup to an off-device destination and rehearse recovery of the complete public runtime. The local database/file restore rehearsal has passed; another copy on the same laptop is not protection against disk failure.
4. Verify the local backend through the unchanged public address, then enable exactly one worker owner against loopback and install the production supervisor task. The task is prepared but installation refuses an unaccepted migration runtime. Current-user tasks require Windows sign-in; unattended service startup across sign-out requires a separately configured Windows service.
5. Keep the laptop awake and online while serving. Test recovery from process and network failures. After local writes begin, restoring the old backend requires reconciliation rather than a blind routing rollback.

No public database switch has been made by these preparation commands. Tokko remains out of scope.

References: [Vercel rewrites](https://vercel.com/docs/routing/rewrites), [Vercel build routing configuration](https://vercel.com/docs/build-output-api/configuration), [PostgreSQL Windows binaries](https://www.enterprisedb.com/download-postgresql-binaries), [cloudflared](https://github.com/cloudflare/cloudflared), [Cloudflare Tunnel setup](https://developers.cloudflare.com/tunnel/get-started/), [frp](https://github.com/fatedier/frp), [rathole](https://github.com/rathole-org/rathole), [Vercel Hobby usage](https://vercel.com/docs/plans/hobby), [ngrok free limits](https://ngrok.com/docs/pricing-limits/free-plan-limits).
