# VEO video production audit

## Current architecture

Studio now owns all video Drive operations. See [Video orders](video-production.md) for the current setup. A new rehearsal tested the local Studio resource link, empty import, staff submission, two MP4 links and revision against the Studio HTTP server with simulated Google and rendering responses. The local PostgreSQL test also verified approval, assignment and service order creation without a VEO parent folder. Production remains disabled pending Studio configuration and a live trial.

## Earlier audit findings before moving storage to Studio

| Area | Finding and resolution |
| --- | --- |
| Intake | Studio requires six form fields. VEO now requests missing fields on production Pages using local Studio. It records partial answers and keeps the private Contact Number separate from Public contact. |
| Approval | The existing ownership trigger increments the conversation epoch on handoff, which previously prevented project creation. The new database trigger verifies the delivered script, version, request, active conversation and expected transition to staff. The regression test loads the actual ownership function. |
| Assignment | A former seller could retain project visibility in VEO. The board, task counts, staff actions and worker now check the current assignment. Drive permissions granted before a reassignment still require manual review. |
| Order | Creating a new service order depends on reviewed deals. The dashboard explains the prerequisite and preserves the existing order option. A deposit request alone never counts as a verified payment. |
| Files | VEO retains the four example levels, stores the brief and script under staff and checks media counts, depth, sizes and file types. Customer messages cannot declare uploads ready. |
| Delivery | The worker verifies the MP4 belongs to the order's version folder before granting Viewer access to the file. This avoids giving contacts access to other files in the folder. |
| Recovery | Interrupted polling retries the same Studio job. Staff can update notes after an explicit failure. The optional remote callback requires signature headers and a valid signed body. Historical opt-outs still work on nonproduction Pages. |
| Financial close | Final acceptance queues the staff check and a summary from verified order facts. Tips remain optional and separate. A fully paid order has no balance request. |

## Tests and their limits

- Ran the repository Vitest suite. The first run identified four failures and seven unhandled dashboard errors. After fixes, all 178 tests in the 14 affected suites passed, including new dashboard tests. Ran all 28 Node tests. Type checking, lint and the offline release inventory passed.
- Used the existing isolated local PostgreSQL pilot with a test contact, temporary staff and team configuration, and all three December 27 migrations in a transaction. Verified the approval, assignment, actual service order function, unpaid amount and transition to folder preparation. Rolled the transaction back.
- Used the supplied Studio HTTP server for a script, import, initial render, export, revision and second link. The renderer and Google responses were simulated. No customer files or messages were used.
- Built an isolated Next.js copy with network access restricted to loopback. It produced 42 static pages and all 142 API routes, including both video endpoints and the video dashboard. The initial copy omitted the ESLint configuration. After restoring it, a separate lint run in that copy passed.
- Checked local configuration presence without printing secrets. The worker preflight stopped on absent Page IDs. The Studio directory, render key, staff email map and Drive credentials were also absent from the local worker environment.

## Before turning on live traffic

Configure Studio's managed links, run VEO's worker check and use separate staff and customer trial accounts. Verify the staff resource folder, MP4 access, revision loop and verified payment amounts before expanding access. Review sharing in Studio when staff change.
