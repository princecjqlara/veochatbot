# Hourly calendar reads

The calendar automatically refreshes once per hour while visible. Focus and
online events do not trigger additional reads before that hour is due. The
calendar keeps its manual **Refresh report** action, disabled during an active
read. Changing the reporting month, Page or selected date still loads that
selection on demand.

Month data and selected-day details are cached for one hour in each warm
application worker, replacing the previous 30-second and 15-second lifetimes.
Changing dates reuses the month rather than repeating its salary and inquiry
queries. The month cache accepts reports up to 8 MB, with a 24 MB total bound
and least-recently-used eviction. This avoids silently skipping all caching
for complete reports above the former 2 MB entry cutoff. A cold worker or an
evicted selection may need a fresh read; this is not a global persistent cache.

Live authentication, role, Page grants and branch membership are checked before
every cached response. Cache keys include the current authorization scope.
Responses remain private and `no-store`; they are not cached by a shared CDN.
Failures are not cached as successful or empty reports. Explicit manual refresh
bypasses saved values and overlapping requests share the current read.

The ads connection panel continues its hourly status check, but does not trigger
a second automatic calendar refresh. Its user-requested source actions can
still refresh the calendar. Other report callers retain their existing callback
behavior.

Scopes with more than four Pages skip the expensive combined query. Calendar
Page reads run serially, retaining the existing deadlines, complete-result
checks and deduplication. Individual Page and day-detail SQL timeouts confirm
database recovery and unchanged Page access before a bounded read retry.
Financial changes and other mutations are never automatically replayed.

The shared adaptive polling utility also prevents a backoff cap from shortening
the requested interval. A caller requesting one-hour polling cannot be reduced
to two-minute polling by the default cap. Existing short live-work intervals
retain their current cadence.

The live audit caught a salary read failing in about 200 milliseconds while
the calendar remained available. A controlled regression test reproduced a
matching failure when background slots were occupied. Salary,
operations, employee profiles, Business Insights, creative analytics and warning
reads now use a separate two-slot report client. Its named read RPCs can queue
briefly; background work and mutations keep their existing clients. Report
outages still open their own circuit and fail closed. Calendar reads retain
their independent client, so an unrelated report cannot open its recovery gate.

Verification includes simulated one-hour expiry, repeated focus/online events,
slow reads, cache memory bounds, manual refresh, date changes, permission
revocation and real connection-guard recovery. Infrastructure monitoring and
capacity protections remain enabled. These changes reduce avoidable work;
they do not guarantee availability during provider failures or capacity exhaustion.

Production deployment `dpl_3uy1ifn4kPpVL116STLk2gu9gLQm` passed 618 release
tests, TypeScript validation and the production build. All 11 live owner
sign-in and core application checks passed after promotion, including salary
and the full 15-Page calendar.

Live cache verification waited beyond the former 30-second expiry, changed
the selected date and reopened the original date. Both responses retained the
same monthly snapshot; the new day loaded in 3.4 seconds and the previously
loaded date in 0.54 seconds. Cold full-scope loads still took 34–39 seconds.

Database size remained above the configured 500 MB application budget.
Monitoring and bulk-work protection remain enabled. Additional index
compaction was deferred when preflight resource checks failed; no further
indexes or business records were removed during this follow-up.

## Subsequent recovery recheck

Regression tests exposed two additional recovery edge cases. A selected Page
was incorrectly required to equal the account's entire Page scope after a
timeout. Selected-Page reads now verify that the requested Page remains
authorized; full-scope reports still require exact Page coverage. Revoked Pages
remain blocked and retries retain their original Page filter.

The route also started salary and Page reads simultaneously. With the actual
availability guard in its single-probe recovery state, the route reproduced a
503 despite a healthy recovery response. Page inputs, salary and day details
now run sequentially. This avoids rejecting a request's own recovery probe and
reduces the calendar's peak database activity further.

Once resource checks permitted it, the five deferred index rebuilds completed
online. They reclaimed 26,959,872 additional index bytes, with every rebuilt
index retaining its definition, owner and underlying table file. All public
indexes were valid afterwards; no business records were deleted. Database size
fell from about 523.5 MB to 496.6 MB during this recheck.

The 500 MB value is the configured application budget. The existing warning
starts at 350 MB and critical status starts at 400 MB, preserving headroom
before the budget is reached. Being below 500 MB does **not** clear critical
status. Thresholds and bulk-work protection remain unchanged.

The final follow-up deployment, `dpl_C2jY5JTPcPSfMSBwM9MQB5tUdGLY`, passed
623 release tests, TypeScript validation and the production build. All 13 live
checks passed after promotion, including full-scope calendar, selected-Page
calendar and explicit manual refresh. The selected Page loaded in 4.0 seconds
and its manual refresh completed in 4.7 seconds. No provider restart or storage
threshold increase was needed during this recheck.
