# Local PostgreSQL pilot

This is an isolated test of the maintained Next.js app. Production's Vercel address, environment, source database and deployment are unchanged. All test services bind to `127.0.0.1`. Test data, tools, credentials, backups and evidence are under `D:\VEO-Local-Test`.

Run commands from `veobot\tokko-chatbot` in PowerShell. Node 22 is required.

```powershell
npm run local:start
npm run local:health
npm run local:stop
```

Open `http://127.0.0.1:3210` to sign in, then `http://127.0.0.1:3210/local-test` for the contact update demonstration. Pilot account emails and their generated password are in `D:\VEO-Local-Test\accounts.json`. Use the Owner and Member accounts in separate browser profiles to test shared access. The Other Tenant account must be denied access to the first tenant's Pages. No database or service credentials belong in a browser.

## Provisioning and recovery

These commands are for an uninitialized pilot. The two source commands make bounded, read-only catalog/schema requests. The remaining commands use local files and loopback services.

```powershell
npm run local:inspect
npm run local:capture-schema
& .\scripts\local-test\install-tools.ps1
& .\scripts\local-test\build-vector.ps1
npm run local:init
npm run local:schema
npm run local:seed
npm run local:calendar
npm run local:build
npm run local:start
```

The installer reuses the portable PostgreSQL 17 binaries already present in `.vercel\physical-reclaim-20261202\tools\pgsql`, downloads the pinned official PostgREST 16.6 Windows archive and verifies its SHA-256. The pgvector build uses the existing Visual Studio 2019 C++ tools and Windows SDK to compile tag 0.8.2 for the local PostgreSQL installation. These are machine-specific provisioning prerequisites, recorded in `evidence\tools.json` and `evidence\vector-build.json`.

Database port: `55440`; private PostgREST: `54331`; private file/realtime supervisor: `54332`; application: `3210`. PostgreSQL requires generated SCRAM credentials. PostgREST has no anonymous role and requires a short-lived service JWT plus the database's instance marker. The browser cannot proxy arbitrary REST requests through Next.js.

The launcher overrides source environment values in the child process, uses `.next-local-test` and a separate TypeScript configuration, and loads a network guard before the application. Node fetch, HTTP/TLS and raw sockets reject external destinations. Local browser policy restricts connections, images, media and forms. Production continues to select its existing backend when the local flags are absent. Stop the app before rebuilding. Builds use two CPUs and a 1536 MiB V8 heap; checks run one worker at a time.

The scheduler manifest contains the inventoried PostgreSQL jobs and all Vercel cron entries, each disabled. The supervisor refuses an enabled manifest; cron and real external webhook routes return `409 LOCAL_TEST_DISABLED`. The signed-in local demo endpoint can exercise explicitly marked Facebook, Telegram, email and model substitutes. Application code that calls a real integration receives a blocked-network error.

## Repeatable verification

```powershell
node scripts/local-test/verify.mjs typecheck
node scripts/local-test/verify.mjs regression
node scripts/local-test/verify.mjs archives
npm run local:build
node scripts/local-test/check-artifacts.mjs
npm run local:start
npm run local:acceptance
npm run local:restart-test
npm run local:restore-test
npm run local:load
node scripts/local-test/report.mjs
```

Run these sequentially on this 8 GB laptop. `local:acceptance` deliberately stops/restarts only the test database. `local:restart-test` restarts the test backend and database. They must never target production. Tests create and clean their own pilot fixtures; completed queue events remain as persistence evidence.

The acceptance runner checks sign-in, suspension, expired sessions, tenant/Page isolation, contact saves, two independent authenticated SSE sessions, active permission revocation, SQL rollback, duplicate events, queue leases/retry timing, a report RPC, the restored 1536-dimensional vector search, signed media, overwrites, token expiry, traversal, corrupt files, quota exhaustion, real archived-event retrieval, disabled integrations, and database outage recovery. The client tests cover coalescing, backoff, periodic refresh and cleanup. They do not replace a visual two-browser check.

`local:calendar` verifies all 354,735 records in the existing calendar backup, restores a 256-message sample through the original codec and checks every serialized column. The source's compacted calendar view also requires a control row: this command derives its retired format state from the restored schema, remaps its object ID locally and keeps its worker disabled. Missing format state prevents application startup. File removal preserves the source storage deletion protection and enables its Storage API delete setting only within the local file transaction.

Backups use an exported PostgreSQL snapshot, store a checksummed custom dump and checksummed files, and restore into a separate `veo_local_restore_*` database. All table counts and canonical serialized-row SHA-256 values are compared, including the original private backup samples. The original archive codec, manifests and immutable envelope store verify archived events. See `evidence\restore-test.json` and the timestamped `backups` directory.

`local:load` first measures 12 successful serial contact reads. It offers at most half that observed rate, capped at four requests/second, two in flight and 32 requests. It reports latency, errors, process/host memory and disk use. This small dataset and short test cannot establish production capacity.

## Reset

Reset is destructive only within this pilot. It requires the exact instance UUID shown in `D:\VEO-Local-Test\.veo-local-test.json`, a matching marker in the running test database, a real unlinked root directory and verified target paths.

```powershell
npm run local:reset -- --confirm-instance=THE-EXACT-INSTANCE-UUID
```

It stops the pilot, removes its cluster, files, archives, backups and generated account/runtime files, and retains tools and evidence. Missing/mismatched database identity or a linked/outside path causes refusal. Reinitialize after resetting. A reset cannot run while the test database is down; start it with `node scripts/local-test/pilot.mjs start-db` first.

## Compatibility and acceptance limits

The current source is PostgreSQL 17.11; the existing portable binary is 17.7. The major version matches; the portable patch should be updated before any later hosted migration. pgvector 0.8.2 matches the source and is checked through the original search RPC. `pgcrypto`, `pg_trgm`, `uuid-ossp`, `plpgsql` and `pg_stat_statements` restore locally. `pg_cron` and `supabase_vault` are inventoried but absent: scheduling is disabled and vault has no application-function dependency in the catalog inventory. Any future job that requires a Supabase system catalog or resource-metrics service needs a separate implementation and compatibility check.

The source schema, functions, triggers, policies and sequence definitions are preserved in a verified dump and inventory. Local ACLs intentionally grant the private Node service access and revoke browser roles; the existing account, tenant and Page SQL checks remain in use. Source ACLs are retained as evidence. The file adapter implements the storage operations used by uploads, receipts, archives, media and exports, with private buckets, signed capabilities and checksum-checked reads.

The full existing account backup is checksum-verified. Representative Page/contact records are restored into application tables with disabled Page tokens, while original Page/user/contact/message/vector rows remain verbatim in a private sample table. Those backups predate the current workspace, so accounts and tenant memberships for the demo are newly generated. This does not prove a full current-data migration, a complete message-history import, or all receipt workflows. Receipt routes requiring real Facebook evidence intentionally fail when that integration is blocked; route regression tests use substitutes, and full end-to-end receipt parity remains a blocker. The compatibility report must keep pilot acceptance false until these gaps and the visual browser test are resolved.

The report and evidence are local. Production is not switched by passing this pilot. A later stage must establish a secure stable connection to the other laptop, measure its capacity, rehearse migration/recovery, address the remaining integration/storage dependencies, and confirm Vercel plan suitability. Keep the existing public Vercel address. No account transfer, domain change or live-data deletion is included.

Official references: [PostgreSQL Windows binaries](https://www.postgresql.org/download/windows/), [PostgREST configuration](https://docs.postgrest.org/en/stable/references/configuration.html), [PostgREST 16.6 release](https://github.com/PostgREST/postgrest/releases/tag/v16.6), [pgvector Windows build](https://github.com/pgvector/pgvector/tree/v0.8.2#windows).
