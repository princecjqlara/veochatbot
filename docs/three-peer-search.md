# Serving contact search during migration

The server can use three Supabase databases for the workspace contact list while Database 1 still accepts and retains all writes. Database 1 rechecks the actor, Page and tenant, searches its assigned contacts and checks the live custom fields. Two signed requests, each valid for 12 seconds, restrict remote reads to the authorized Pages, search and row limit. Each destination verifies its own receipt, identity and signature. The server combines the results by timestamp down to microseconds and then by contact UUID. It supplies Page names from the live authorized Pages and returns the original response fields.

## Consistency

Any statement changing contacts or assigning a Page to a tenant invalidates the published read snapshot inside the same transaction. The marker uses one of 4,096 buckets and contains no contact data. A new search uses the original scoped Database 1 query while the marker is present. The existing trusted worker compares the full contact rows under repeatable read and commits both destination receipts before publishing them on Database 1. It clears only the markers visible to that snapshot. An overlapping change leaves a new marker or aborts the acknowledgement. A failed or interrupted transfer leaves the source authoritative.

Large offsets over 100, an unavailable peer, a receipt mismatch or a stale worker sample also use the original complete contact query. A denied user stays denied. The service returns no partial search. The Supabase Cron sample and the signed-in Windows worker remain independent of the app deployment.

## Operating checks

From the application checkout on the trusted computer run the following commands.

```powershell
$env:NODE_EXTRA_CA_CERTS = (Resolve-Path -LiteralPath '.vercel/veo-supabase-public-roots.crt').Path
node --env-file=.env.local scripts/three-peer/sync-contacts.mjs --auto
node --env-file=.env.local scripts/three-peer/verify-search.mjs
```

The comparison fails on any source fallback. Wait for a completed sync if changes are pending. The installer is a one-time preparation command. The SQL definitions require separate keys generated on the trusted host. Do not store keys or tickets in source or logs.

An application rollback to the previous contact route uses the original scoped query while Database 1 remains complete. To stop split reads and pause staging immediately set `enabled=false` on the private `veo_placement.contact_watch` singleton on Database 1. Leave the history transfer task enabled. Resume by setting `enabled=true, applied=NULL` and verifying a fresh sample. Never retire any primary contact with this read path installed. It requires the original table for complete reads, permissions, custom fields, foreign keys and edits.
