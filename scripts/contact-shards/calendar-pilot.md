# Offline calendar storage pilot

Run `node scripts/contact-shards/calendar-pilot.mjs` and `npx vitest run scripts/contact-shards/calendar-pilot.test.mjs` from the VEO app checkout. This uses installed PGlite in memory, synthetic rows and local SQL definitions. It accepts no data, connection strings or migration switches.

The test uses two Pages, reused IDs across Pages, a disabled Page, noncanonical manual IDs, unsigned PSIDs, microsecond timestamp ties, three evidence states and linked and unlinked rows. It keeps unlinked and sparse history in ordinary rows. For linked history it groups by Page, packed PSID and Manila day, sorting by time and full message ID. A block holds 6–16 messages. SQL arrays keep timestamp precision, bytes and nulls. A packed PSID belongs to a Page and must never be joined across Pages without that Page.

## Comparisons

- Baseline reproduces the ten stored columns, unique Page and MID key, partial inbound and evidence time indexes, and timed conversation lookup from migrations 202612020006, 202612150006, 202612150011, 202612150027 and 202612150028.
- The first candidate stores a locator row per full ID with a second unique block and slot index. This preserves exact lookups but may increase total size.
- The second stores full IDs inside blocks and uses a nonunique GIN index over 16-bit postings to identify candidates. Every positive result must match the full packed ID, Page and canonical event key. A deliberate false posting must miss. GIN cannot enforce global uniqueness. A production design would need a separate transactional reservation and duplicate guard spanning hot and grouped data.
- Each size includes heap, TOAST and indexes via `pg_total_relation_size`. Each candidate includes its ungrouped rows and excludes the other prototype. Negative savings mean the candidate consumes more space. Keep the original representation if the proposed layout does not shrink. Synthetic results cannot predict the percentage for the live 203 MB relation.

### Local measurements on 28 December 2026

Each scenario used 8,192 synthetic rows. Values include allocated relation pages, so results depend on row order, PostgreSQL version, block fill and fixture size.

| Messages per peer | Rows grouped | Baseline bytes/row | Relational locator bytes/row | Packed bytes/row | Packed saving |
|---|---:|---:|---:|---:|---:|
| 24 | 5,466 | 337 | 409 | 287 | 14.84% |
| 2 | 0 | 337 | 367 | 366 | −8.61% |

Both scenarios passed 162 replay cases each, with zero row or projection differences. Preserve the original layout for sparse history and retain the full source until every production dependency and fallback has been proved independently.

## Safety and integration dependencies

The pilot compares every field in both directions using `EXCEPT ALL`, checks daily counters and an evidence window, and reuses the migration's real replay predicate. It also tests missing rows, corrupt digest and omitted posting lists. On mismatch the source remains authoritative. A real reader must use a verified whole snapshot or the complete original source, never mix partially restored and original records.

| Integration | Requirement before any migration |
| --- | --- |
| Calendar writers and compatibility view | Preserve uniqueness and identity packing in 202612020006/7, mirroring, grants, RLS and original write behavior. |
| Replay and archive links | 202612150027 pins linked rows and batches. Preserve history batch foreign keys, exact replay even when a Page is disabled, route ownership and event key matching. Do not bypass the protection triggers. |
| Export and reporting | Verify real history-window cutoff, 251-row tie boundary and after-key pagination, lane and unlinked source merge, per-Page calendar inputs, employee profiles, inbound date scans and first-response ordering. The pilot tests representative projections only. |
| Echo and archival classification | 202612150013, 202612180001 and 202612190001 depend on exact Page, ID, peer, direction, source and timestamp comparisons. Keep current hot writes and archive eligibility unchanged. |
| Contact-shard routing | Before accepting a grouped route, prove tenant and Page isolation, dedupe across tiers, batch hashes, concurrent writes, recovery and access when a shard is offline. Benchmark read amplification and temporary disk requirements separately. |

No production migration, live measurements or live fallback is included. Dropping rows, rebuilding indexes and relaxing pinned history are outside this experiment.
