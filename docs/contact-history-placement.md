# Contact history placement

## Serving records

Each workspace contact maps to one of 1,024 stable slots using its tenant, internal Page and Page-scoped Facebook ID. Pinned conversations take precedence. Staff ownership and workload never enter the hash. The owner dashboard retrieves counts on demand through the existing service-only contact placement RPC. Its calendar counts cover linked message bodies, excluding the earlier conversation pilot, live inbox, archive receipts and the calendar index itself.

Database 2 stores encrypted history in packed blocks. Database 3 uses separate row encryption and indexes. Counts, allocated bytes and request rates can differ. Contact master rows, accounting, permissions, the live inbox, reporting indexes and duplicate delivery protection remain on Core.

## Deployment

1. Verify credentials and independent key backups for each database on the trusted transfer host. Keep local settings in the ignored environment file. Vercel production uses project identifiers, service keys, API URLs and encryption keys. Keep maintenance SQL connections on the trusted host.
2. Deploy both readers and verify exact reads, exports and authorization before directing any traffic to Database 3. Complete any in-flight transfer with its original journal format.
3. Install migration 005 while holding the history transfer lock. Its watermark records the final pre-cutover batch. Check all 1,024 slots and every pinned exception. Migration 006 adds calendar counts to the Head panel.
4. Enable VEO_SHARD_02_READS, VEO_SHARD_03_READS, VEO_CONTACT_HISTORY_PLACEMENT and VEO_SINGLE_OWNER_HISTORY on the transfer host. Keep VEO_CONVERSATION_ROUTING false. A single-owner journal is incompatible with mirrored mode. New batches go to one destination and have a separate verified encrypted local backup.

## Historical migration

The supervised scripts in scripts/contact-shards use the original December receipts and are deliberately scoped to those receipts. Run from the project root on the trusted host with the approved CA and local environment. No service role key or client identifier is a command argument.

- For the original December 15 batches, run legacy-transfer.mjs in plan, transfer, prune and verify modes. The script checks the encrypted original backup, source digests, frozen contact map, lookup, body and destination proof. Short digest prefixes only select candidate rows. Full sorted digest proofs must match for both partitions. Preserve the temporary encrypted staging files until the migration and verification finish.
- For December 27–28 mirrors, run rebalance-history.mjs in plan, publish, prune and verify modes. Both owners must reproduce the exact saved row before the read route changes. The script refuses a mixed publication state. It supports separate commit recovery if one owner commits cleanup first.
- Keep the original batch receipt and calendar link immutable. A supplemental directory records counts and publication time. Existing reader leases get five minutes before cleanup. The retained owner and backup must be verified before removing any redundant body. A temporary inventory mismatch during copying or the reader grace period is expected. Require an exact match at completion.
- Run scripts/verify-live-offload.mjs, scripts/verify-customer-shards.mjs and scripts/veo-shard-capacity.mjs after transfers. Separate capacity warnings from missing records. Confirm Core and both destinations have valid indexes. Never replay customer notifications to test storage.
- On an interrupted migration, preserve both encryption keys, the local encrypted backups, staging files and journal. Resume the same mode to recheck existing commits. Do not revert to a reader that assumes the immutable original batch owner after a split is published. To recover an unavailable destination, restore its authenticated records from the protected offline copies and recheck the directory before resuming transfers.

## Capacity

The transfer host and its encrypted recovery files are now essential. Keep an independent protected backup of that recovery directory and its keys. PostgreSQL can retain space after deletes. Monitor allocated bytes and growth separately from logical record counts. Keep historical imports paused when the storage gate requires it. The compact calendar, replay keys and contact references require a separate data model and reporting validation before they can be removed from Core.
