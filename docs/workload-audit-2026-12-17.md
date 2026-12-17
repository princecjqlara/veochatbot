# VEO workload audit, 17 December 2026

A Facebook broadcast produced a short burst of outbound notifications. Each
notification had a distinct recipient, message ID and event key. Each matched
one inbox row and one smaller calendar record. Events processed twice still
had only one inbox row per ID. The audit found no evidence of a duplicate
insertion loop. The originating tool could not be confirmed.

## Database growth

The following changes in allocated space include indexes and ordinary traffic.
The comparison uses the two snapshots with per-table measurements. All times
are in Manila and MB are decimal.

| Core allocation | Change from 11:42 to 12:51 |
| --- | ---: |
| Event inbox | +8.061 MB |
| Reporting calendar | +1.229 MB |
| Other database files | +0.410 MB |
| **Total, rounded independently** | **+9.699 MB** |

The inbox and calendar accounted for 95.8% of the increase. From 12:51 to
14:08, Core grew a further 0.426 MB. The other two workspace databases stayed
flat. The later checks found no lock waits. Peak database load during the
broadcast was unavailable.

Each broadcast notification required 760 bytes in the inbox and 134 bytes
in the calendar before indexes and file allocation overhead. The repeated
message text occupied 118 bytes of the inbox row. The calendar stored
reporting fields without a second copy of the text. These row sizes are
already included in the allocation figures.

## Impact and next checks

The longest delay from a customer message's Facebook timestamp to inbox
receipt rose from 1.34 seconds in the preceding ten minutes to 70.61 seconds
during the burst. In the following ten minutes it fell to 1.49 seconds.
This interval includes upstream delivery. It cannot isolate the delay to a
single service.

1. Space out broadcasts to reduce peak traffic. Reducing the number of sends
   or changing retention is necessary to reduce the stored volume for the
   same event format.
2. Test earlier lossless archiving of completed automated notifications on
   an isolated copy. The [archive selector](../supabase/migrations/202612150015_veo_dense_archive_batches.sql)
   requires seven days of age. Preserve [event deduplication](../supabase/migrations/202612030001_veo_webhook_ingest_batches.sql),
   reporting, staff handoffs and export history. Measure index growth and
   space reuse after archiving. See [storage protection](veo-storage-protection.md).
3. Check whether a report slot is complete before requesting another full
   [operations report](../src/app/api/workspace/handoff/route.ts). Two calls
   over a 124-second sample used 10.89 seconds of database execution time.
   Preserve partial delivery recovery and permission checks for each send.
4. Verify customer replies separately from inbox completion. A completed
   event can still have a failed reply. Check outbound acknowledgments and
   staff takeover status before retrying.

The audit used read-only database transactions and health checks. Vercel
billing data for the burst was unavailable. [Webhook ingestion](../src/lib/veo-events.ts)
can process multiple events per request, so row counts alone cannot establish
billed invocations or active CPU time.
