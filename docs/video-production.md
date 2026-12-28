# Video orders with Studio-managed links

For the hosted jobs API, see [Hosted Studio production and rollout](hosted-studio.md). The remaining instructions cover the older local and remote providers.

VEO handles intake, approvals, staff assignment, service orders, revisions, payment summaries and Messenger delivery. Studio handles Drive authorization, folders, files and permissions. VEO's video workflow needs no Google credentials or parent folder. Existing chatbot media indexing is independent.

## From order to delivery

1. VEO collects the creative brief. Local Studio production asks for missing business fields before generating the script. VEO sends the draft to the contact. **REVISE** with notes requests changes. **APPROVE V1** approves the current script.
2. The project goes to the existing eligible seller or the next available Ready seller. Staff can request a deposit, create a service order or link the matching order. A deposit request alone does not record payment.
3. After order creation, VEO asks Studio for the staff resource link. The request includes the Page, contact, staff, order and project identifiers, display names, selected creative details and approved script. The assigned employee opens **Video orders → Open Studio resource folder** and uploads the media. The brief and script remain available in VEO.
4. Staff select **Files ready · Send to Studio** and optionally provide production notes. Only the current assignee or Owner can confirm. Studio imports from its own saved location. An empty folder returns the task to staff. The customer has no upload step.
5. Studio renders the approved copy, publishes the MP4 and supplies the customer link. VEO validates both links and rejects a preview pointing at the staff folder. It sends the output link and asks the customer to approve or request changes. Staff never enter customer Google credentials in VEO.
6. **REVISE** with changes triggers another cut from the prior version. **APPROVE VIDEO V2**, for example, accepts version two. VEO alerts staff and sends the price, verified amount, any remaining balance and optional coffee tip. Staff check receipts and finish the review.

## Local setup

1. Apply the pending migrations in order on staging first. Use `202612270001_veo_service_orders.sql`, `202612270002_studio_review.sql` and `202612270003_veo_video_production.sql`. The video schema assumes the current VEO ownership, staffing, sales and receipts migrations.
2. Set `VEO_PRODUCTION_PAGE_IDS` to the same comma-separated VEO Page UUIDs on the app and worker. Keep production IDs separate from script-only `VEO_STUDIO_PAGE_IDS`. In **Video orders → Production and payments**, the Owner configures payment instructions and optional coffee tips and enables the Page. Enable commercial video intake and use a trial contact. New service orders require reviewed deals.
3. On the worker set `VEO_VIDEO_PROVIDER=studio`, `VEO_STUDIO_DIR` to the folder containing server.mjs and `VEO_STUDIO_OPENAI_KEY` to the private render key. This installation uses `C:\Users\Cj Lara\Downloads\studio-api\studio-api`. The worker reads the local Studio API key and stores project tokens under Studio's private directory.
4. On the **Studio server** follow the section **Studio-managed links for VEO** in Studio's README. The original transfer-only API needs the added jobs in `server.mjs` and `resources.mjs`. Arrange Google authorization and access there. Start the server with `.\studio-api\start.ps1 -Video` from its package root.
5. Run `npm run video:check` from VEO. The preflight checks Studio authentication, Codex, video readiness and support for managed links. It performs no real transfer. Run `npm run video:worker` persistently on one host. The worker polls at 15-second intervals.

Local Studio uses the project jobs `prepare_resources`, `import_resources`, `create_video` or `revise_video`, then `publish_output`. Only Studio resolves the file paths. It returns the staff folder URL as `resourceUrl` and the ready video link as `outputUrl`. Repeated requests reuse the existing job ID. A failed publication can be retried without rerendering the video.

## Optional remote contract

For an external API that implements the following contract, set `VEO_VIDEO_PROVIDER=remote`, `VEO_VIDEO_API_URL`, `VEO_VIDEO_API_KEY` and `VEO_VIDEO_CALLBACK_URL` on the worker. Configure the app and provider with the same dedicated `VEO_VIDEO_CALLBACK_SECRET` of at least 32 random characters. The local Studio server uses its own project jobs and polling.

All submissions use HTTPS JSON, a bearer token and an Idempotency-Key equal to the requestId. The external service must bind each resource and render to its project and order. Repeated POSTs with the same requestId must return the same job or result.

| Endpoint | Request | Response |
| --- | --- | --- |
| POST /scripts | Project, version, creative details and any previous script and feedback | 200 with `script` up to 1,600 characters, or 202 to poll again |
| POST /resources | Project and order IDs, Page/contact/staff IDs and names, creative details, approved script and script version | 200 with `{"resourceUrl":"https://drive.google.com/drive/folders/STAFF_FOLDER_ID"}` or 202 to poll again |
| POST /videos | Project and order IDs, version, script, selected details, notes, callback URL and any revision feedback and previousRequestId | 2xx acknowledgment and a signed callback |

The provider owns access and returns separate HTTPS links on drive.google.com. Send a callback to `/api/video/callback` with the exact request ID, project ID and version. Use `done` with outputUrl, `needs_resources` to request another staff upload on the first cut, or `failed` for a failed render.

```json
{
  "requestId": "33333333-3333-4333-8333-333333333333",
  "projectId": "22222222-2222-4222-8222-222222222222",
  "version": 1,
  "status": "done",
  "outputUrl": "https://drive.google.com/file/d/OUTPUT_FILE_ID/view"
}
```

Set `x-veo-timestamp` to Unix seconds and `x-veo-signature` to the hexadecimal HMAC-SHA256 of that timestamp, a literal dot and the exact UTF-8 request body. The allowed clock difference is five minutes. Sign retries with a fresh timestamp. Duplicate delivery callbacks are acknowledged once, stale attempts return 409.

## Trial and daily use

- Run `node scripts/test-studio-bridge.mjs "C:\Users\Cj Lara\Downloads\studio-api\studio-api"` for an isolated API compatibility test using simulated Drive and rendering responses. It exercises the supplied server with an initial cut and one revision.
- Test a restricted trial Page with two orders for the same contact. Verify staff can edit the correct media and the customer can open only their previews. Check the payment summary against verified receipts before wider rollout.
- A customer opt-out stops project automation. **Stop production** prevents later steps. It cannot recall messages, cancel an external job in progress or revoke existing Drive permissions. A changed or released assignment hides the project from the former staff member in VEO and pauses the worker. Review and remove existing Drive permissions manually when changing staff or closing the order. An assigned project needs the original seller claim to continue.
- Messenger sends wait for a valid automated reply window. If a send is unconfirmed, inspect the thread. The Owner can release a missing production message after two minutes. If it was delivered, avoid replay and reconcile with staff. If a remote provider has not called back after an hour, check its job history before authorizing a fresh attempt. The same request ID is reused on transient HTTP errors.
- Run the focused checks with `npm test -- --maxWorkers=1 src/lib/__tests__/video src/lib/__tests__/studio-review.test.ts src/app/api/facebook/webhook/route.test.ts`. Use trial accounts to confirm real Drive sharing, Studio transfers, Messenger delivery and any remote callback signatures before expanding access.
