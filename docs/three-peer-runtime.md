# Three-peer runtime and rollout limits

The production app continues using its deployed readers and writers. The new server paths are opt-in. Do not activate them with the planning map. The existing `veo_placement.planned_slots` lists do not grant write permission.

## Implemented paths

- The TypeScript client resolves the owner from the tenant, internal Page and exact PSID. It pins three distinct Supabase projects, the versioned owner map and each slot's generation. A stale route, missing credential, wrong project or unavailable destination produces an error. There is no default write destination on these paths.
- The Facebook path validates the signature and normalizes messages before routing. It derives the other participant from sender and recipient, including Page echoes. It uses a Page-specific key for changes. Before ingest it binds the event key to one conversation on a deterministic receipt owner. Retries retain that binding and repeat the idempotent local ingestion. Claim and finish verify the slot generation. Replay binds the webhook's database client to the owner. The old path is unchanged when the feature is off.
- The optional calendar view `view=peer_activity` reports counts for the chosen Manila day and authorized Pages. Each peer checks authorization and returns its local slot coverage, including empty slots. The server verifies the actor, tenant, scope, launch time, all 1,024 assignments and message timestamps. It returns only aggregate counts. Unavailable peers or ownership discrepancies block totals. Salary, commissions and the existing calendar UI still use the original path.
- The Studio script worker obtains a bounded candidate list on each peer, checks the active Page scope and expected contact owner and processes at most five across all peers. The new SQL operation checks the generation within each state change. The compare-and-set into sending must succeed before delivery. A transfer must drain outstanding sends, including uncertain results, before retiring the old owner. The separate video worker and Jaucian mappings still require migration.

## Isolated checks

Run from the app root with the existing verified CA and local maintenance credentials. The manual rehearsal expects the pinned proposal in the ignored Vercel directory. The scheduled version reads the staged lists from the three peers. Neither will accept a modified plan with the same ID.

```powershell
node --env-file=.env.local scripts/three-peer/rehearse.mjs
node node_modules/vitest/vitest.mjs run --maxWorkers=1 scripts/three-peer src/lib/veo-peer
npm run typecheck
```

The extractor reads PostgreSQL catalogs only under a read-only transaction. It reconstructs supported types, column nullability, primary keys, simple uniqueness and foreign keys, including pgvector for knowledge embeddings. It deliberately does not copy executable expressions, triggers, raw defaults, production rows or access policies. A separate reviewed subset of financial and calendar rules is installed on the isolated peers. Check the warnings in each result before drawing conclusions about parity.

The fixture transfer follows contact foreign keys and the packed Page and PSID calendar key. It verifies the complete row values and a receipt before any fixture retirement. Only fresh in-memory peers from the isolated schema installer qualify for cleanup. The closed databases are disposable. Inbox tests use the repository's actual slot, peer, batch ingestion and claim functions with synthetic dependencies, scope and capture functions. No external sends occur.

## Deployment dependencies

The following are server-only controls for a future fully prepared release. All remain disabled by default.

| Setting | Meaning |
| --- | --- |
| `VEO_THREE_PEER_CLIENTS_ENABLED` | Permit construction of server-side peer clients with existing workspace and project safeguards |
| `VEO_PEER_INBOX_CONFIG` | Server JSON with 1,024 numeric owners, 1,024 positive epochs and a Pages array under `pages` containing `fb`, `tenant` and `page` strings |
| `VEO_THREE_PEER_MAP_SHA256` | Digest from `peerMapDigest` for the approved active owners and epochs, separate from the six-scope planning fingerprint |
| `VEO_PEER_INBOX_ENABLED` | Route signed ingestion and replay to peer queues, mutually exclusive with the earlier conversation routing mode |
| `VEO_PEER_ACTIVITY_ENABLED` | Allow the explicitly selected activity report |
| `VEO_PEER_STUDIO_ENABLED` | Use the peer-owned script queue and checked Studio state transitions |

The SQL files in `scripts/three-peer` are outside automatic migrations. They require reviewed equivalents of the original workspace schema, scoped identity, Page authorization and revocation logic, the local source functions and a verified owner and generation for each slot. Do not apply them alone to the archive databases.

Before cutover, migrate prior inbox keys and archive lookup proofs, resolve pinned assignments, synchronize minimal authorization references, fence every legacy writer, complete the contact UUID lookup and wire the rest of the workflows. Verify cross-peer payment and operation uniqueness with concurrent sessions. Reconcile object storage and external sends. Test backup restoration and a bounded change-capture process before transferring a real slot. Use the [deployment checklist](three-peer-dependencies.md) to track these gaps.
