# Conversation routing and history transfer

15 December 2026 · Live customer directory and history placement · New inbound writes remain on Core

## Current placement and supervised recovery

On 15 December the expanded transfer moved 388,968 additional completed events. [Migration 027](../supabase/migrations/202612150027_veo_calendar_history.sql) links the existing calendar primary key to a private history batch. Core measured 325,654,195 bytes after the two transactional rewrites and 334,272,179 bytes with the export index. Database 2 held 398,394 encrypted records including the 9,426 pilot events. The pilot measurements below describe the earlier layout.

[Migration 028](../supabase/migrations/202612150028_veo_calendar_export_window.sql) bounds the new export branch to the next 251 records, including all ties at its timestamp boundary before sorting by exact event key. It preserves the receipt cutoff and final distinct-client count. The original full history projection remains available for comparison. The [export verification](../scripts/install-calendar-export.mjs) exercises the real query body using temporary export jobs. It leaves the live queue alone. Migration 028 is already installed.

The new links cover 217,189 messages and 171,779 older inbox rows that already had empty payloads. The latter retain exactly their surviving fields. They do not reappear as messages in exports. Core retained all 2,082 pending rows and 2,369 other completed rows. The older 41,602 private archive entries are separate. The combined count is 444,447.

For each linked event, the calendar provides the exact canonical Facebook ID, customer, direction and occurrence time. Core also retains the original receipt time, SHA-256, reporting eligibility and an immutable reference to the Page, tenant, owner, batch and encrypted backup. The new transfer places history separately from the writer directory. It never assigns a conversation or changes the owner of new inbound messages. Linked rows and their Page mappings are protected. Migration `202612170001` revokes application access to the former Head calendar transfer. It keeps the keys and trigger that prevent duplicate Facebook deliveries. Account for their continued growth. A verified replacement for their replay keys is required before they can be retired.

### Operating procedure

Use the [trusted connection setup](restored-database-verification.md) from this repository. Run each command with Node 22 and the intended private local environment.

- `node --env-file=.env.local scripts/veo-shard-capacity.mjs` reads both hosts, allocated bytes, batch counts, remaining inbox and business totals. Exit 2 indicates attention, including less than seven full days of headroom at the historical stress rate. Exit 1 indicates an incomplete check. Check the resource sample age, WAL, project quotas and account usage separately. The stress estimate uses the December pre-transfer 90th percentile of 28,687,258 retained bytes per active day. Applying that rate independently to each project tests concentration risk. It cannot establish the future rate.
- `node --env-file=.env.local scripts/verify-calendar-history.mjs --progress` reopens every published backup and owner record, checks every proof, and samples application reads. Use `scripts/verify-conversation-shard.mjs` separately for the original lane pilot. Run these while transfers are stopped. The two databases cannot provide an atomic shared snapshot.
- The [installer](../scripts/install-calendar-history.mjs) is for a database at 026. The live database already has 027. It rehearses the schema and protected mappings before accepting the reviewed SQL digest. Never edit an installed migration.
- `node --env-file=.env.local scripts/migrate-calendar-history.mjs 10000 1` rehearses a single transfer. Even rollback consumes temporary disk, transaction log space and network traffic and creates an encrypted recovery file. A supervised run takes the batch size, a finite batch count and `--commit=<reviewed version>`. The version binds the implementation. Each batch selects up to 10,000 eligible events, independently binds their exact contents to a deterministic Page batch, verifies the reopened backup and reconstructed SQL rows, then verifies the stored ciphertext digest, decryption and owner API before removing exact originals under a lock. Recheck both hosts before any future run. Do not schedule this tool.
- A lost connection or a lock timeout may leave an owner batch without a Core manifest. Freeze other writers. Compare the totals and the last reported phase. Resume with the same selection size and unchanged inputs. Identical retries recheck existing ciphertext including the authentication tag before publishing. If inputs have changed, reconcile the encrypted local copies with the outstanding owner batch first. Never purge unknown copies or redeliver them as webhooks.
- `node --env-file=.env.local scripts/compact-calendar-history.mjs inbox` and the corresponding `calendar` command produce separate previews. These are exclusive, supervised operations. Only use `--compact=<preview token>` in an approved paused window. Each transaction rechecks free space, row signatures, counts and index definitions, and rolls back on drift. Avoid routine rewrites.

Backups are encrypted files named by `veo_routing.calendar_batches.backup_hash` beneath the current Windows user's local VEO-Recovery directory. The local key recovery file uses Windows DPAPI. For an owner outage, pause reporting, use the verified backup and original pointer for each lookup, restore ciphertext to the same owner and verify every digest before resuming. No backup contains the missing original text of an already cleared legacy payload. Keep independent off-site recovery for both databases, the Core directory and the encryption key. Local recovery alone cannot cover the loss of this machine and the owner.

Production needs the updated readers and the five server-side shard settings checked in [deployment inventory](../scripts/lib/veo-deployment.mjs), including `VEO_SHARD_02_READS=true`. The inventory checks names only. Validate the real configuration, report latency and recovery before resuming. Keep the 350 MB bulk target, 400 MB pause and 500 MB budget. Reserve additional capacity or prove sustained offload before a prolonged restart.

## Historical handoff

[Migration 026](../supabase/migrations/202612150026_veo_history_handoff.sql) and the [owner batch reader](../database/conversation-shards/history-batch.sql) are installed. Database 2 now holds the authoritative encrypted records for all 9,426 pilot events. Core retains their exact replay keys, lane references, digests, timestamps and reporting flags. There are 9,421 message events and five other events. The inbox contains 393,419 remaining rows, including all 2,082 pending items. The release compared contacts, calendar, orders, payments and the pending checksum. No Page accepts new remote writes.

Deploy the updated application with the configured server-side owner reader and `VEO_SHARD_02_READS=true` before enabling any report workers or resuming Vercel. The older export worker cannot interpret the new report pointers. With the updated worker, a missing or unverifiable encrypted object aborts the report. Keep the independent backup and protected key available.

### Checks and recovery

- Run [the independent verifier](../scripts/verify-conversation-shard.mjs) with the trusted CA and local environment. It checks every published digest, including transfers still in the copy phase and those already removed from Core.
- [The handoff tool](../scripts/handoff-conversation-history.mjs) rehearses by default. It checks paused operation, project identities, idle queues, host headroom and current inventory. It verifies the owner batch reader, writes an encrypted local backup, checks its reconstruction in a temporary PostgreSQL table, and compares all original rows before deleting only exact matches. The commit argument binds the two SQL files and the selected records. The destination reader can remain installed if Core rolls back. Verify both sides before retrying.
- The pilot backup ID is `f21f2b35e2608b010fcda41ed2d384cec9baa3d9c657812bc4318b700ac2e36d`. The file is under the Windows user's local VEO-Recovery project directory. Run `node --env-file=.env.local scripts/verify-history-handoff.mjs <backup-id>` to compare its original records against the live directory and sample both application readers. The key backup is protected under the current Windows account. This is local recovery, with no off-site recovery test.
- If the destination fails, pause reporting and restore the ciphertext to the same owner using the verified backup, the original published pointers and the history codec. Verify each SHA-256 digest before publishing a repair. Never replay a backup through the live webhook. Restoring into Core requires a coordinated reversal of the replay guards and report union. Disabling the remote reader alone cannot restore migrated events.
- [Physical compaction](../scripts/compact-offloaded-inbox.mjs) is separate. A preview packs temporary table ranges and rebuilds a temporary key. The supervised operation requires the matching preview token, an idle deployment, host headroom and an exclusive lock. It compares logical signatures and index definitions after the rewrite. Avoid running it on every batch.

### Observed storage change

| Core checkpoint | Allocated bytes |
| --- | ---: |
| Before the handoff | 609,203,891 |
| Just before the physical rewrite, including directory overhead | 613,717,683 |
| After inbox compaction | 596,498,099 |
| After rebuilding four indexes | 591,959,731 |

The net decrease was 17,244,160 bytes. It includes reusable gaps from earlier work, so extrapolating this ratio to other batches would overstate the benefit. [The index rebuild](../scripts/pack-history-indexes.mjs) recovered 4,538,368 bytes of the total, including 1,949,696 bytes on the calendar. It retained 441,744 calendar rows and reset the normal fill policy after the build.

The prior lane pilot used `scripts/transfer-conversation-shard.mjs --expand 10000`. Its Page filters restrict which assignments it can make. Use the current placement procedure above for immutable history. Never schedule an exclusive rewrite as routine cleanup.

## Customer routing release

The two live databases now share a 1,024-bucket directory maintained in Core. Each customer's tenant, internal Page ID and Page-scoped sender ID determine a stable bucket. Slots 0 through 511 resolve to Core by default and 512 through 1023 resolve to the second database. An existing conversation assignment takes precedence, including a lane pinned to Core. These counts describe the routing decision. Customer master records and the financial ledger still reside in Core.

| Verified item | Result |
| --- | ---: |
| Customers evaluated | 66,972 |
| Core route | 32,289 |
| Second database route | 34,683 |
| Existing conversation assignments retained | 2,531 |
| Profiles with orders or active closed deals | 110 |
| Encrypted financial profiles on the second database | 61 |
| Assigned remote customers eligible to skip an empty profile lookup | 34,622 |

The [customer profile endpoint](../src/app/api/workspace/route.ts) uses [the financial reader](../src/lib/veo-customer-shards.mjs) when `VEO_CUSTOMER_SHARDS_ENABLED=true`. This flag is enabled in the local environment. A deployed server needs the same code and server-side configuration to use it. A verified empty profile takes one authorized Core read for the financial rows. Changes to orders, stage, payments or closed deals change the revision. A missing, stale or unavailable copy causes an authorized Core read. A conditional write refreshes a missing or stale encrypted projection. The reader rechecks authorization before returning a remote result and filters financial rows to the caller's seller branch. A permission failure must never be handled as an empty profile.

The initial comparison matched all 210 orders, 108 payments and 108 active closed deals in both directions. The 61 encrypted profiles included 123 orders, 59 payments and 66 active closed deals. No extra financial entries were added to consolidated reports. The independent verification decrypted all 61 profiles and checked one application read per destination and a denied actor. Run `node --env-file=.env.local scripts/verify-customer-shards.mjs` to repeat these checks with the configured TLS trust bundle. An out-of-date projection will fail this strict verification until refreshed. Never print the profile contents.

Core allocation measured 609,072,819 bytes after the routing changes, up 188,416 bytes from the history pilot. The secondary profile table with indexes occupied 106,496 bytes. This is a read optimization and a routing foundation. Moving the transaction sources still requires changing their dependent views, triggers, foreign keys, payment verification and payroll reconciliation together.

### Migration order and rollback

1. [Migration 020](../supabase/migrations/202612150020_veo_virtual_customers.sql) and [the encrypted profile table](../database/conversation-shards/customer.sql) are installed by [the two-project installer](../scripts/veo-customer-shards.mjs). It seeds both owners, compares financial rows and verifies ciphertext before publication.
2. [Migration 021](../supabase/migrations/202612150021_veo_shared_customer_routing.sql) links new conversations to the same hash. [The installer](../scripts/install-shared-customer-routing.mjs) simulates moving a bucket, checks generation conflicts and rolls the simulation back. It compares pending records using Unix timestamps so a change of session timezone cannot change the checksum.
3. [Migration 022](../supabase/migrations/202612150022_veo_conversation_transport.sql) provides the Core queue operations. [The owner inbox](../database/conversation-shards/inbox.sql) stores authenticated ciphertext. [The transport installer](../scripts/install-conversation-transport.mjs) verifies a synthetic write, duplicate, readback and rollback without invoking any customer handler.
4. [Migration 023](../supabase/migrations/202612150023_veo_empty_financial_profiles.sql) skips empty financial reads. [Its installer](../scripts/install-empty-financial-profiles.mjs) checks populated profiles, 128 empty profiles and an access denial.
5. [Migration 024](../supabase/migrations/202612150024_veo_routed_receipts.sql) indexes the verified message key, lane, sequence, digest, timestamps and reporting flags after receipt publication. Successful processing queues eligible inbound customer text for demographic analysis. Completed non-message events keep the compact replay key.
6. [Migration 025](../supabase/migrations/202612150025_veo_routed_reporting.sql) supplies the scheduler hint, owner lookup and page-scoped reporting pointers. The [installer](../scripts/install-routed-reporting.mjs) applies 024 and 025 together. It requires a paused system with no active Page writes, no routed tickets and an empty encrypted inbox. Its probe uses temporary records within a savepoint. It verifies the service role, denied actor, export cutoff, claim ownership and recovery limits before rolling back the probe. Use the script only before the first routed write.

### Routed reporting and recovery

The two Core migrations are live. Application changes are in the local workspace. Vercel remains paused. The live verification found 245 matching migrations, 2,531 retained assignments, zero routed tickets and zero routed messages. All 2,082 unfinished Core records retained the same checksum. Core measured 609,203,891 bytes, up 131,072 bytes since the customer routing release. No retained inbox rows were removed.

The scheduled workspace worker checks for missing receipts after 30 seconds when routing is enabled. It attempts at most five per run. The next read waits one minute and doubles to a maximum of one hour. Missing bodies still need the original webhook redelivery. The scheduler checkpoint includes due routed work even if Core is idle. The worker can still process Core during a remote recovery failure. A ticket awaiting its first successful publish blocks later work in the same conversation.

For new routed messages, Core filters export candidates by Page, receipt cutoff, cursor and selected contacts. The demographic reader selects up to 24 sources before requesting bodies. The [server reader](../src/lib/veo-routed-reporting.ts) requests at most 25 encrypted messages per batch, validates identity and checks the original authorization and result again. If the report changes or a body cannot be verified, the operation fails for retry. Owner lookups return completed routed records with `archived=false`. Older historical copies still depend on the retained Core row and its digest.

Keep both read and recovery paths available for any future routed data. Turning off the routing flag after accepting traffic also stops the recovery worker. Before any pilot, test draining a closed destination, delayed receipts, restoration and reversal with independent database connections. Review stalled work in collection status before resuming collection.

All five installers default to transaction rollback. A write requires the exact fresh rehearsal fingerprint. Disable `VEO_CUSTOMER_SHARDS_ENABLED` and restart the local server to revert profile reads. No reversal of ledger records is necessary. Keep `VEO_CONVERSATION_ROUTING=false` until the inbound release checks below pass. No Page has remote writes enabled. Additional projects require a separately verified transport and credential mapping before a directory reassignment.

## Live transfer and verification

Core project `fxjqwcqeyjfrfnkavjqc` now has a private directory. Project `wwxxvfgylzlhmjrffblx` owns encrypted historical detail for the selected reads. The local server has `VEO_SHARD_02_READS=true`. Vercel remains paused and its environment has not been changed. The destination is closed to new assignments and all live Page write flags remain off.

| Committed batch | Events | Conversations | Uncompressed source bytes |
| --- | ---: | ---: | ---: |
| First verification | 1 | 1 | 881 |
| First expansion | 1,000 | 753 | 972,609 |
| Second expansion | 8,425 | 1,777 | 7,970,963 |
| Total | 9,426 | 2,531 | 8,944,453 |

The pilot selected Pages with 1 to 10,000 eligible inbox records. It required an identified contact, no unfinished queue lane, no recent interaction and complete groups of at most 250 retained, identifiable events. Events had to be successful, unleased, free of errors and older than seven days by occurrence and receipt time. Older archives and cleared payloads remain on their prior paths. The final dry run found zero more qualifying rows within this pilot. Larger Pages and active conversations were excluded.

The [transfer](../scripts/transfer-conversation-shard.mjs) compresses and encrypts each original PostgreSQL row with AES-256-GCM. The destination receives opaque keyed identifiers and ciphertext. It receives no unencrypted conversation text or customer identifier from this transfer. The application [reader](../src/lib/veo-shard-history.mjs) uses the Core owner check before and after retrieval, validates scope and digest, and returns the original record through the existing owner-only event archive endpoint. During the initial copy the original Core row supplied the digest and reporting inputs. Migration 026 replaced that dependency for the completed pilot.

The independent [verification](../scripts/verify-conversation-shard.mjs) decrypted all 9,426 destination records and checked their SHA-256 digests against Core. It verified coverage by conversation plus one live API read on each of three Pages. Pending queue checksums, contact, order and calendar counts stayed unchanged. All 402,845 inbox rows, including 2,082 pending events, remained in Core during the initial copy.

Core allocation rose from 607,729,331 to 608,884,403 bytes. The destination history relation with indexes occupied 7,356,416 bytes, including 5,490,281 bytes of encrypted content. This phase added a second read location and rollback coverage. No disk savings are claimed. Further expansion should follow work on Core retention, recovery and distributed report parity.

### Operations and recovery

- Use verified TLS for the PostgreSQL connections. The local PowerShell session used the existing trust bundle at `.vercel/veo-supabase-public-roots.crt` via `NODE_EXTRA_CA_CERTS`. Run `node --env-file=.env.local scripts/verify-conversation-shard.mjs` for read-only verification. It prints aggregate results.
- The installer and transfer scripts default to rollback or preview. A write requires the exact preview fingerprint with the same inputs. The installer applies only the two reviewed Core migrations and the isolated owner SQL. The transfer checks the deployment pause, capacity, migration inventory, leases, original records and independent key recovery. A destination commit can precede publication. Reconcile any extra rows by batch before resuming. Never discard an ambiguous transfer.
- After handoff, keep the historical reader enabled for migrated records. Use the recovery procedure above.
- The generated data key is server-only. A separate Windows DPAPI recovery file was written and reopened under the current Windows account in the VEO recovery directory. Keep a secure independent key backup before changing machines. Rotate the supplied database password and secret API key separately. Replacing the data key without a tested re-encryption procedure would make history unreadable.

## Decision and scope

A new Facebook conversation has one owner for its message bodies. Use the tenant, internal Page UUID and Page-scoped customer ID as the identity. For inbound and standby events use the customer sender. For a Page echo use the customer recipient. The same person on two Pages can have two owners. Anonymous Page changes continue through the existing Core ingestion path.

The local rehearsal implements **message storage sharding** for new conversations. Core still coordinates the queue, duplicate protection, contacts, calendar, permissions, processing order and business data. This means Core remains on the request path and can still become a bottleneck. There is no automatic primary failover. The [archive proposal](veo-history-sharding-plan.md) covers a separate lifecycle. Never move active conversations according to an archive batch rotation.

## New inbound events in the isolated rehearsal

1. [Signed webhook ingestion](../src/lib/veo-events.ts) verifies and normalizes the delivery before calling a persistence function in chunks of up to 50. The app's default remains the existing Core RPC. The [server transport](../src/lib/veo-conversation-transport.ts) connects the same queue logic to service-only operations in both databases.
2. [Core](../supabase/migrations/202612150018_veo_conversation_directory.sql) checks launch time, Page and tenant, archived identities and current inbox records. Pages outside the pilot use legacy ingestion. On registered Pages an existing contact or unfinished Core lane stays pinned to Core. Previously registered shard assignments always take precedence over newly created contacts.
3. For a new customer, locate the virtual bucket and confirm its destination is enrolled for that Page and accepting assignments. Persist the winning assignment once. A closed destination must keep serving its existing conversations. With no eligible owner, new work requests a retry.
4. Reserve an ordered ticket with the exact event key and content fingerprint. Write the encrypted message directly to the [owner inbox](../database/conversation-shards/inbox.sql). Its fixed database identity, Page, tenant, peer, key, sequence and content digest must match. It stores one immutable row. Retries read the existing row.
5. Publish the verified receipt in Core and run contact and calendar capture transactionally before acknowledging. Failed groups return HTTP 503. Successfully published groups deduplicate on redelivery. A readback worker can reconcile an owner write that lost its acknowledgment. A missing or mismatched body remains blocked pending redelivery or investigation. No fallback copy is written to Core.
6. The rehearsal worker leases only the oldest pending event per conversation, fetches from the owner, checks scope and lease again and invokes an injected handler. A failed handler backs off. A successful completion replaces the queue ticket with an exact encoded replay key and lane reference. Handlers still need idempotent external effects if a response is lost after delivery.

## Running the rehearsal

From the application directory run `node node_modules/vitest/vitest.mjs run src/lib/__tests__/veo-conversation-router.test.ts --maxWorkers=1`. The [tests](../src/lib/__tests__/veo-conversation-router.test.ts) create three in-memory PGlite databases, install isolated SQL fixtures and use synthetic signed deliveries and fake handlers. They do not require hosted credentials. PGlite serializes queries within each instance. Overlapping application calls are useful for retry tests, but separate PostgreSQL sessions are still needed for lock and deadlock testing.

The Core directory and owner-only pointer are migrations 018 and 019. The owner SQL has its own installer and must only run on the separate destination. The live Core trigger checks the route_writes flag, which defaults to false. Activating the guard before all writers are integrated would block legacy writes.

## Before live inbound routing

- Rehearse production-size traffic with multiple PostgreSQL connections. Measure Core directory, replay keys, contact and calendar growth, actual table and index bytes, peak write volume, latency and recovery. Small tuple-size tests do not establish storage savings.
- Pin the actual project identities and restrict server credentials to the necessary private operations. Enforce query timeouts, cancellation and bounded connection pools. Confirm a complete backup and restore across the directory and every owner, including sequence continuity.
- Audit existing conversation identities, including historical-only customers, before registering a Page. Seed legacy ownership during a fenced cutover. A missing historical contact cannot be inferred from an expired payload. Rehearse legacy writers, changes of Page ownership, disabled Pages and credential rotation.
- The signed replay and wake paths now include the optional routed drain. Test real worker concurrency, customer priority, chatbot and Jaucian behavior, handoff, seven-day outreach and duplicate-send protection with delivery suppressed. Exercise bounded recovery during a prolonged owner outage and add alerts for stalled reservations. Test delayed contact capture and out-of-order deliveries.
- Compare full multi-page exports and demographic reports on mixed history with the same records on Core. Complete deletion, retention and archival across owners. Recheck current access before returning a result. A missing shard must never silently truncate an export.
- Pilot one Page with explicit operator control. Stop new assignments first during rollback, keep serving pinned owners, drain open tickets and verify a reverse migration before removing a destination. Reverting to the old webhook alone could split a conversation.
## Database 3 · standby history owner, 16 December 2026

The third database is registered in Core with `accepting=false`. It has its own owner identity and encryption key. No live inbound assignments, financial buckets or customer records were moved. The active conversation transport and financial writer remain on the existing owners. The new reader only supports sealed history with an explicit batch and a verified owner. Unknown destinations fail closed. The third project does not contribute to current growth headroom.

For a read-only installation check, start in the maintained app folder and use the existing protected environment files.

```powershell
$env:NODE_EXTRA_CA_CERTS = (Resolve-Path '.vercel/veo-supabase-public-roots.crt').Path
node --env-file=.env.local --env-file=.env.shard03.local scripts/setup-history-database-03.mjs verify
node --env-file=.env.local --env-file=.env.shard03.local scripts/secure-veo-activity.mjs verify
```

The earlier `verify-third-database.mjs` is for an empty candidate. It should no longer identify this installed database as unused. The new verifier checks the pinned identity, installation fingerprint, capacity RPC, client denial and database permissions. The operator's encrypted key copy lives under `%LOCALAPPDATA%\VEO-Recovery\history-database-03`. Preserve the Windows profile and the original encryption key. Rotation of database login credentials must leave the data key intact.

On the installed standby, use `node --env-file=.env.local --env-file=.env.shard03.local scripts/setup-history-database-03.mjs trial` for a synthetic transaction. With the trusted CA above, it re-encrypts 25 invented records from the Database 2 key to the Database 3 key, compares the batch after reading through the service role, and rolls back. Expect `verifiedAndRolledBack=25` and `committed=false`. Run both read-only checks again afterwards. This rehearsal leaves Core's directory untouched. A future migration must also test directory cutover, recovery and reversal under concurrent reads.

### Isolated recovery and size comparison

With only the isolated local pilot database running, use `node --env-file=.env.local --env-file=.env.shard03.local scripts/rehearse-standby-recovery.mjs`. The script requires the original Windows profile, the protected Database 3 key copy and the verified Database 2 backups. It checks the local pilot identity and connects only to loopback. Keep the app and listener stopped. Stop the pilot database after the check.

The rehearsal compares original ciphertext with the separately saved event records, encrypts complete calendar batches under the existing standby key, and reads every record through the local service role. It reverses each assignment in a temporary directory and confirms the source still reads. It then measures the same encrypted records in packed blocks, checks every digest and samples the packed reader. The transaction rolls back. No data or SQL is sent to the remote standby.

The two size measurements cover the history relation and indexes for each layout. The packed result excludes the residual empty history table, system catalog growth and transfer overhead. Neither number predicts how much space the source database will return. A simulated directory update does not test the live pinned routing tables or concurrent application readers.

Keep `VEO_SHARD_03_READS=false` until the secrets exposed during setup have been replaced, the host is monitored separately, readers have been deployed and an independent recovery copy has passed verification. Before placing records, implement and rehearse a destination-aware transfer and rollback with exact per-batch digest comparisons. Existing handoff tools target Database 2. Do not point them at Database 3. Never enable live assignments to a history-only destination.
