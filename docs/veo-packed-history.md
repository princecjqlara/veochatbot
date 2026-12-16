# Database 2 encrypted history maintenance

This procedure is specific to the paused VEO release and its 51 immutable Database 2 batches. The 398,394 lookup keys and sealed records remain on the same owner with unchanged Core routing. Keep Database 3 assignments disabled. The original read RPC names and arguments remain available. The new implementation checks both stores, including during a partially completed run. Older transfer scripts stop once this layout exists.

## Recovery before a change

Run scripts from the VEO application root on the authorized Windows profile. Set `NODE_EXTRA_CA_CERTS` to the absolute path of `.vercel/veo-supabase-public-roots.crt`. Use `node --env-file=.env.local` for these scripts. Never place backups, environment values, or key material in Git.

1. The read-only `scripts/backup-packed-owner.mjs --backup` saves encrypted batches, directory and manifest under the profile's existing VEO-Recovery folder. It rejects an unexpected owner, a missing protected key copy, or a different existing file. Keep the original data key. The backup is already present on the operator profile.
2. With only the isolated pilot database running, `scripts/rehearse-packed-owner.mjs` restores and verifies the complete backup in a rolled-back transaction. It exercises both RPCs, role restrictions, mixed reads, duplicate rejection and reversal. `scripts/rehearse-owner-space.mjs` separately tests group commits, vacuum and index reclamation on session-local tables. Stop the pilot afterwards.
3. Verify Vercel access with `node scripts/verify-jaucian-pair.mjs` and `node scripts/verify-veo-vercel.mjs`. Confirm the intended VEO project is paused. Keep deliveries, routing and imports disabled. Check the release checklist for outstanding production reader and integration checks.

## Supervised change

Run `scripts/pack-veo-owner.mjs` without arguments to test a seven-record batch on the owner and roll back. A fresh successful trial prints a version bound to the backup, SQL and migration code. Verify the intended change and the production approvals before using either write mode.

* `--pilot=<version>` commits only the seven-record pilot and verifies a packed and original lookup through the hosted owner API.
* `--finish=<version>` requires a successful pilot. Each transaction migrates up to four batches and 30,000 records from the physical tail. It checks each original digest and the packed copy before removing redundant rows. It verifies the combined view and authorized RPCs before commit, checks the API after commit, then runs ordinary vacuum outside the transaction. It never truncates the table directly. The final audit checks every packed digest and that the original table is empty before rebuilding its indexes.

If a check fails, stop. A failed transaction rolls back. An earlier committed group remains readable in the combined layout. Inspect both stores and the directory before resuming. Do not restore the old RPC definitions while any packed entries remain. The `reverse` helper is transaction-scoped and requires both table locks and sufficient headroom. For a full recovery restore the encrypted backup on an isolated database first, validate every digest and compare the directory before planning a cutover.

Recheck `scripts/verify-conversation-shard.mjs`, `scripts/verify-calendar-history.mjs --progress` and `node --env-file=.env.local --env-file=.env.shard03.local scripts/veo-shard-capacity.mjs --include-standby`. A zero aggregate shortfall does not guarantee seven days of capacity on each active host.
