# Database recovery, 26 November 2026

This records the initial recovery. Later loader fixes, hourly caching, completed
index rebuilds and the final capacity measurements are documented in
[Hourly calendar refresh](calendar-hourly-refresh.md#subsequent-recovery-recheck).

The live application intermittently returned database-unavailable errors. Both
configured PostgreSQL pooler routes initially timed out. A basic REST read took
9.7 seconds, the Metrics API timed out, and detailed provider health reported
failed REST, auth and storage checks despite the broad project status saying
healthy. PostgreSQL logs recorded statement timeouts across ingestion,
maintenance, receipt reads and platform queries. The initiating infrastructure
cause is not established.

A normal managed restart of the existing `mjuluaqrvbnycisnarzi` project restored
the database and its API services. PostgreSQL restarted at
`2026-11-26T11:45:34.782Z`. No database reset, history deletion, plan change or
credential change was performed. Subsequent observations showed healthy
maintenance phases, fresh metrics, no resource-pressure flag, and more than
1 GB available on the data disk.

## Calendar recovery defect

The calendar still failed after database recovery. Its combined monthly read
could legitimately take about eight seconds, while the application abandoned
it after five. The combined-read deadline now allows nine seconds, around the
existing eight-second database query limit, before attempting smaller reads.

A live trace also reproduced a separate failure after an SQL timeout: the
availability gate permits one recovery probe, but the calendar started two
Page slices simultaneously. One slice received `SUPABASE_CIRCUIT_OPEN` and
cancelled the other slice, preventing recovery. Combined-query SQL timeouts now follow the
same sequential scope probe as transport timeouts. Only a successful probe
with unchanged Page access allows bounded parallel slicing. Genuine outages,
permission changes and incomplete reports still fail visibly.

The calendar now also uses a separate connection guard with two read slots.
Background workers cannot open its recovery circuit. Only its explicitly
declared read RPCs may briefly queue; mutation requests do not queue. Calendar
failures log the SDK error code without logging customer records or credentials.

The corrected loader returned all 15 authorized Pages against the live
database in 23.7 seconds after a combined-read timeout. Sixty-two focused calendar,
route and connection-gate tests passed, including regressions that exercise
the real availability gate, background-failure isolation and bounded read admission.

The release uses the exact prior production source archive with only the
calendar loader, its route, the database client and their tests replaced.
Existing unrelated workspace edits were not included.

Production deployment `dpl_22PoPvpJyQee4rVVPMtJ8Mx9HkrW` passed 550 release
tests, TypeScript validation and the production build. The live alias was
verified against that deployment. All 11 real owner sign-in and application
checks returned HTTP 200, including accounts, Pages, contacts, receipt context,
receipt reviews, storage health, salary and the complete calendar. The calendar
took 33.7 seconds; successful recovery does not imply that large reports are fast.

## Capacity and deferred work

The database was approximately 537 MB after recovery. A resource-bounded online
rebuild of `veo_event_inbox_pkey` reduced that index from 50,364,416 bytes to
35,946,496 bytes, reclaiming approximately 14.4 MB. Its definition, owner,
validity and underlying table file were verified unchanged. Subsequent index
maintenance stopped at the memory safeguard; do not report the entire planned
compaction as completed.

The database remains above the application's 500 MB budget. Optional bulk work
remains paused. Fresh physical disk measurements continue to permit bounded
receipt submissions; a successful storage-health HTTP response does not mean
the capacity warning has cleared. No budget or protection threshold was raised.

The event inbox retains an outstanding backlog. Service recovery and passing
interactive checks do not prove that this backlog has drained. Existing
scheduled workers retain their leases and retries; no dispatcher was manually
invoked or customer message replayed for verification.
