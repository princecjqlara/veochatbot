# Lossless storage audit and compaction, 1 December 2026

The live database measured 698.6 MB before this maintenance. The initial audit
separated PostgreSQL table/index usage from object-storage file bytes.

| Item | Measured bytes | Approximate MB |
| --- | ---: | ---: |
| Webhook event inbox, including indexes | 325,115,904 | 325.1 |
| Calendar message metadata, including indexes | 178,069,504 | 178.1 |
| Contacts, including indexes | 56,008,704 | 56.0 |
| Receipt/review/photo/submission tables, including indexes | 2,105,344 | 2.1 |
| 79 retained receipt photos in separate object storage | 17,686,460 | 17.7 |

Receipt records are approximately 0.3% of the database. The webhook inbox and
calendar metadata account for about 72%. Photo file bytes are a separate storage
measurement and are not an additional 17.7 MB inside the PostgreSQL database.

All 79 files had registered, undeleted, unexpired photo records. Nine files were
attached to pending reviews; seventy were registered uploads without a review
attachment. They remain subject to the existing draft/expiry policy. None was
deleted or recompressed for this task. Removing live draft evidence would not
meet the requirement to preserve functionality.

## What can be compacted safely

Read-only `pgstattuple_approx` measurements found the event heap about 92.2%
occupied by live tuples, calendar message heap about 96.5%, and contacts heap
about 93.7%. These are approximate physical measurements, not exact live-row
counts. The larger opportunity was index space: the two largest primary-key
indexes had roughly 67% average leaf density, and some working indexes retained
deleted pages. The audit extension was created inside a transaction and rolled
back afterwards.

`scripts/compact-veo-indexes.mjs plan` selects worthwhile B-tree indexes from the
recent audit. The current plan estimates 59.1 MB across twelve indexes. This is
an estimate; the completed run's measured reduction is authoritative.

`apply` rebuilds one index at a time using `REINDEX INDEX CONCURRENTLY`, four MB
of maintenance memory and no parallel workers. It checks fresh resource health,
temporary disk headroom, existing index builds and old transactions before each
operation. A session-pooler connection holds the shared maintenance advisory
lock only during each rebuild, allowing scheduled work between indexes. If
resources deteriorate, it stops; `apply --resume` preserves completed results
and continues the same plan without rebuilding completed indexes again.

Verification checks index definitions, owners, primary/unique constraints,
readiness/validity and the underlying table file. The table file must remain
unchanged. Retained photo object IDs, versions, ETags and sizes are compared
before and after. Interrupted temporary indexes can be removed only when they
are invalid, unconstrained, match the original definition and belong to that
operation. No blocking fallback or backend termination is used.

Use `verify` after successful completion, followed by the authenticated live
application checks. JSON measurements are retained privately under
`.vercel/compaction-20261201/`.

## Completed production maintenance

All twelve planned indexes completed and passed the independent verification.
Measured index space reclaimed was **61,046,784 bytes (61.05 MB)**. Database size
went from **698,652,339 bytes** at the original plan to **637,346,319 bytes** at
verification. This net database change also includes normal concurrent upkeep;
the index measurements identify the space attributable to this operation.

The first large rebuild reclaimed 19.56 MB before a current memory check
deferred further work. After memory recovered, the same plan resumed and
skipped that completed index. Resource thresholds were not lowered.

Every rebuilt index retained its definition, owner, key/uniqueness constraints
and underlying table file. No public indexes were invalid afterwards. All 79
retained photo object versions, ETags and sizes were unchanged, and no photo
objects disappeared during the run. All thirteen authenticated application
checks passed afterwards, including receipts, salary, full calendar, selected
Page and explicit calendar refresh.

The database remains above the existing 500 MB budget and its 400 MB critical
threshold. This maintenance does not claim that the capacity warning is cleared.

## Limits

No photo format, dimensions, image data, financial values, contacts, messages,
deduplication keys or retention periods are changed by index compaction. The
script performs no table rewrite or business-row deletion. There is no app
deployment or schema/permission redesign for this operation.

Compaction can reclaim physical index space, but cannot make retained live
history stop growing. It should not become another frequent background task.
The 500 MB application budget and its existing warning/critical thresholds
remain unchanged. A smaller database can still exceed that budget.

References: [PostgreSQL concurrent index rebuilding](https://www.postgresql.org/docs/17/sql-reindex.html#SQL-REINDEX-CONCURRENTLY),
[physical tuple statistics](https://www.postgresql.org/docs/17/pgstattuple.html),
[Supabase database and disk measurements](https://supabase.com/docs/guides/platform/database-size).
