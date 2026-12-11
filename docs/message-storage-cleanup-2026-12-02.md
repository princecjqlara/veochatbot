# Message identity audit and redundant queue storage cleanup

The live audit checked 349,325 webhook keys. All used the `messaging` channel;
no mirrored `messaging`/`standby` duplicate keys were present. The valid primary
keys enforce one webhook event per event key and one calendar record per
`(page_id,message_id)`. Outbound messages also have a valid unique message-ID
index. The raw profile-message, profile-snapshot and workspace archive tables
were empty. These checks found no duplicate message identities to delete.
Repeated human text with different source message IDs is not a duplicate record.
Additional grouping checks found zero duplicate lead-stage transitions and zero
duplicate message-linked ad-referral groups.

The calendar table is a separate metadata projection for counts, timestamps and
response reporting. It does not contain another full conversation transcript;
removing it would remove reporting inputs. Message IDs and this projection are
retained.

## Redundant derived values

`veo_event_inbox.conversation_key` was stored as a generated value for every
event. It is used by the claim function and application worker only while an
event is pending. When the existing seven-day retention process clears a
completed payload, the old expression changes its value into
`page_uuid:event_key`, storing another complete copy of the already-retained
event key. A read-only sample found about 107 bytes of routing text per completed
row, averaged over both retired and still-retained payloads.

Migration `202612020001_veo_completed_event_lane_storage.sql` replaces that
generation mechanism with a private `BEFORE INSERT OR UPDATE` trigger. Pending
and processing events keep the exact original expression. Completed events
store no routing value. Requeuing an event reconstructs its original lane from
the same retained columns; incoming and outgoing messages for the same customer
still share a lane, including standby deliveries. The canonical value is also
recomputed if a caller tries to supply an incorrect pending lane.

The migration uses metadata-only `DROP EXPRESSION` and creates the trigger in
the same transaction. It does not rewrite the table, change its column order or
types, change indexes or RLS, or modify existing rows during installation. It
refuses an unexpected original expression. Private trigger execution does not
add client-facing function access.

Historical cleanup is deliberately limited to `status='done'`, `payload='{}'`
and a non-null routing value. Current message payloads, pending events, all
deduplication keys and all financial/photo data are retained. Each bounded batch
compares a SHA-256 fingerprint of **every other column** before and after the
update and rolls back on any discrepancy. Updating only the routing column
does not fire the existing status-specific demographic trigger or insertion
capture trigger. The original queue, ingestion, calendar, demographic and
retention function definitions remain unchanged.

New completions avoid the redundant value immediately. Older completed events
with still-retained payloads are left to the existing retention lifecycle;
there is no new payload deletion or shorter retention policy.

## Release and validation

Run `node scripts/release-completed-event-lanes.mjs preflight`, then `apply`.
Preflight tested 100 completed/retired rows and ten pending rows in a rolled-back
transaction. All non-routing values matched and all pending lanes were unchanged.

`cleanup` uses bounded, paced transactions, a resumable heap-block checkpoint and
the existing shared background-capacity lock. It checks resource and physical
disk headroom repeatedly. A busy or undersized host defers further batches.
Repeated invocations resume without replaying events or repeating completed
updates. `verify` checks the protected definitions, table file, trigger body and
permissions, complete eligible-row cleanup and available pending lanes.

The focused SQL/application tests cover the original
pending expression, anonymous events, Page separation, inbound/echo/standby
ordering, expired leases, completion and requeue transitions, forged lane
attempts, service writes, access boundaries, capture/demographic behavior,
message/metadata preservation and migration refusal/idempotence. The SQL suite
is included in the deployment regression gate. No application code change or
production app deployment is required for this database migration.

## Completed cleanup

The completed run normalized **187,883** already-retired records. It removed
**28,319,813 bytes (28.32 MB)** of repeated routing text and reduced their
combined measured row sizes by **29,071,345 bytes (29.07 MB)**. Every committed
batch passed its SHA-256 comparison of all other columns. Message identities,
payloads, timestamps, attempts and error/lease metadata were preserved.

The final independent bounded scan found **zero** eligible retired routing
values and **zero** pending events without a conversation lane. It checked all
28,633 heap blocks. New completions also avoid the repeated value automatically.
Older completed rows whose payloads are still retained continue their original
retention lifecycle.

Twenty-three focused tests passed, together with full TypeScript validation and
a final targeted type check of the changed SQL-test/module graph. Thirteen live
authenticated application checks passed, including receipts, salary, full and
selected-Page calendar reads, and explicit refresh. No customer messages were
sent or replayed by verification.

The run paused on statement deadlines or insufficient host headroom and resumed
from its checkpoint. The final implementation uses nearby heap-block ranges,
acknowledged transaction rollback before reducing a timed-out batch window, and
an independent bounded verifier. Existing database/storage/pressure thresholds
were not raised or disabled.

## Space measurements

Removed routing-text bytes and row-size reductions are logical storage savings.
PostgreSQL keeps freed heap pages for reuse; they must not be reported as an
equivalent immediate decrease in the physical database size. Any later ordinary
vacuum uses `TRUNCATE FALSE` and no parallel workers. This cleanup does not use a
blocking table rewrite, remove unique message history or raise the existing
500 MB database budget.

The ordinary vacuum completed successfully without skipped-table notices. A
subsequent `pgstattuple_approx` read estimated **48,444,680 bytes (48.44 MB)** of
reusable event-heap space, about **20.65%** of that table's 234,561,536-byte heap.
This includes space that was already free before this operation; it is not an
additional 48.44 MB attributable solely to this cleanup. Only 0.88% of heap
pages needed scanning because the completed vacuum refreshed visibility data.

Physical database size remained about **647 MB**. Row updates and normal live
work can allocate pages while older tuple space becomes reusable. The files
were deliberately not rewritten or forcibly truncated to change that number.
The capacity warning therefore remains valid. All thirteen application checks
were repeated successfully after vacuum, including manual calendar refresh.

Private audit and execution receipts are under `.vercel/message-dedup-20261202/`.
References: [PostgreSQL ALTER TABLE](https://www.postgresql.org/docs/17/sql-altertable.html),
[trigger behavior](https://www.postgresql.org/docs/17/trigger-definition.html),
[space reuse and vacuum](https://www.postgresql.org/docs/17/routine-vacuuming.html).
