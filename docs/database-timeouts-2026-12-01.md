# Database timeout recovery, 1 December 2026

Live diagnostics found a reachable database with no blocking transactions at the
sample time, but substantial resource pressure. Storage health reported about
697 MB against the existing 500 MB application budget, and high swap use. The
event inbox and calendar message metadata accounted for most of the database.
The existing capacity thresholds and optional-work pause remain enabled.

## Editor selection

`veo_automatic_intake_tick` had accumulated 7,857 successful calls averaging
4,349 ms. These cumulative statistics do not count failed executions. Its
per-inquiry editor selection evaluated the full discipline, permission and
Telegram membership predicate even when no editor was Ready. A read-only plan
reproduced about 299 ms of execution for an empty selection, versus 0.111 ms
after applying the canonical predicate's necessary readiness and team filters
first. The scheduled tick can repeat this selection for ten inquiries.

Migration `202612010001_veo_editor_selection_capacity.sql` adds those cheap
filters and retains the authoritative eligibility predicate, fair-turn order,
pending-offer checks, wait policy and previous-attempt exclusion. It preserves
function identity, grants and settings, and refuses an unexpected eligibility
implementation. It does not create offers or run the dispatcher.

Use `node scripts/release-editor-selection-capacity.mjs preflight`, then `apply`
and `verify`. Preflight rolls back its schema changes and compares read-only
selection results for queued inquiries from four teams. Apply requires a recent
matching preflight and an unchanged original function. A private rollback copy
is retained in `.vercel/editor-selection-capacity-original.sql`.

The production migration passed all three modes. Representative checks retained
identical decisions and took 40–47 ms including network time after the patch,
compared with 365–2,765 ms for the original selection under varying load. No
business records or customer messages were created by the release checks.
Twenty-two SQL regressions cover permissions, readiness, membership, manager and
member selection, fair turns, wait policy, repeat attempts and migration safety.

## Calendar recovery

A live full-scope December calendar initially returned HTTP 503 after 22.1
seconds. Other sign-in and core workspace checks succeeded. After the database
patch, all eleven live checks passed, including the full calendar in 9.4 seconds.
This shows intermittent failure; it does not establish that every calendar
failure originated in editor selection.

An SDK regression reproduced an additional calendar recovery defect. Supabase
converts a transport timeout exception into an error object with an empty code.
The loader previously recognized only PostgreSQL `57014` and its own deadline
exception, so the SDK timeout skipped recovery in combined reads, individual
Page slices and selected-day details. All three regressions failed before the
loader change and passed after it.

The loader now normalizes recognized read timeouts before its existing sequential
scope probe and bounded read retry. Permission changes still stop recovery.
Capacity rejection, rate limits, open circuits and unavailable database services
remain immediate failures. Overall deadlines, complete-report checks, serial
Page reads and write behavior are unchanged. The focused calendar suite passed
43 tests.

## Production verification

Deployment `dpl_JDJm7Bq6jbeA9eSUsroF5ELBD6zc` passed 718 release tests,
TypeScript validation and the production build. Its source was prepared from
the exact prior production release with seven declared files replaced or added;
unrelated checkout changes and local environment files were excluded.

All eleven staged sign-in and application checks passed. The cold full-scope
December calendar completed in 13.1 seconds. After promotion, the production
alias was verified against the new deployment, and all thirteen checks passed,
including selected-Page calendar and manual refresh. The warm full calendar
returned in 0.23 seconds; the selected Page took 2.36 seconds and its explicit
refresh took 0.60 seconds. Cache speed does not describe a cold report load.

Subsequent fresh monitoring reported no resource-pressure flag and healthy
maintenance, while database size remained approximately 698 MB and critical.
No dispatcher was invoked manually for verification.

## Remaining capacity constraint

The query fixes reduce avoidable work. They do not make the database smaller or
clear its critical storage status. No financial records, contacts, message
metadata or deduplication keys were deleted, no storage budget was raised, and
no paid plan change or provider restart was performed. Capacity remediation
requires a separate retention/archival decision or a resource change; passing
interactive checks must not be presented as healthy storage capacity.
