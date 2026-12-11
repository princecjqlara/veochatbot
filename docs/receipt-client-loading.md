# Receipt client loading

The reviewed receipt form loads `/api/workspace/deal-reviews/client` with both
the selected client and seller. The server checks the current signed-in account
and `veo_deal_review_context` before reading the contact, that seller's orders,
active Closed Deals and corresponding payments. It does not require demographic
extraction, saved profile fields, legacy finance or lifetime-value calculations.
The full contact profile and its historical branch coverage remain separate.

Each browser read has a 20-second deadline. Temporary server and network failures
receive up to two automatic retries, after two and five seconds. A manual retry
is also available. Retrying keeps payment inputs, selected photos and the
submission request ID. Changing the client or seller cancels the old read and
scheduled retries, and stale responses cannot enable submission. Authorization
errors are shown immediately without automatic retry. Submission remains
disabled until current client and seller orders are available.

The upload and submit endpoints still perform their existing live authorization,
evidence and payment validation. A client-loading retry never submits a receipt,
creates financial records or requests Telegram delivery.

Client reads, evidence uploads, the review inbox and deal saves use a separate
two-request database allowance. A background timeout cannot open the receipt
connection's recovery circuit. Declared receipt read RPCs can briefly wait for
capacity; writes never queue or replay automatically. Real receipt database
outages still fail visibly, and every request retains its current authorization,
storage and financial checks.

`veo-receipt-availability.test.ts` exercises the actual receipt routes with an
unrelated background timeout. It covers client loading, evidence upload, Closed
Deal saves and Done Deal saves. The deployment test gate includes these cases.

Regression coverage is in `VeoDealEvidenceInbox.test.ts` and the client route's
`route.test.ts`: temporary failures, retained inputs and photo controls, seller
changes, scoped orders/payments, unavailable dependencies and denied access.

Approval also queues each seller/Philippine work-date pair once when a client's
stage changes. Migration `202611280001_veo_salary_eligibility_deduplicate.sql`
fixes a PostgreSQL cardinality error when the client has multiple Closed Deals
for the same seller and date. It preserves the trigger's permissions, voided
deal filter, order processing and salary calculations; only duplicate queue
keys are removed. No sale, receipt or payment history is rewritten.

Run `node scripts/release-receipt-entry-recovery.mjs preflight`, then `apply`
and `verify` for the existing production database. Preflight checks an affected
pending approval inside a rolled-back transaction. Apply changes the trigger
only; the normal scheduled worker retains approval and Telegram delivery.
The schema regression completes one selected order among multiple Closed Deals
and checks that the other order stays open, payment is counted once and the
seller/date has one salary queue entry.
