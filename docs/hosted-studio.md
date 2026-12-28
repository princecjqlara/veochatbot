# Hosted Studio for VEO

This is an opt-in worker and workspace extension. No stage is enabled by default. Use a staging tenant and a trial contact before enabling a Page. The original Studio and remote adapters still handle their existing projects.

## Deployment sequence

1. Restore Workspace and Jaucian hosting, confirm scheduler and intake health, review unresolved deliveries, confirm Core capacity and check the existing migration inventory. Keep the laptop general scheduler off. Keep the independent history transfer running. Store no media in Core.
2. On a current staging clone verify 202612270001 service orders, then apply 202612270002, 202612270003 and 202612280001 in order. The last migration adds receipts, event history, a guarded submission wrapper and scoped notification RPCs. It requires the VEO reviewed-deal and Telegram schema. Compare the original functions and grants on the target first. Do not reapply an installed migration.
3. Sign in as Head (workspace Owner) and open Dashboard → Settings → Studio. Enter the HTTPS Supabase Studio function URL and a newly issued API key. Test, then save. Test checks capabilities without starting a job. The saved key is encrypted per workspace and never returned to the browser. A blank key can test the saved URL only. Rotate credentials disclosed in chat before using client data. Pause intake and finish active projects before moving to another URL. Refresh Settings if another Owner saved changes.
4. Use the same NEXTAUTH_SECRET on the server and trusted worker. Back it up privately. Changing it requires re-saving the Studio credentials. A saved workspace connection takes precedence over VEO_VIDEO_API_URL and VEO_VIDEO_API_KEY. Keep VEO_PRODUCTION_PAGE_IDS (internal UUIDs), VEO_VIDEO_PROVIDER=hosted_studio and VEO_VIDEO_STAGES consistent on both hosts. Keep local script-only Pages disjoint. Start with scripts only, a commercial intake trial contact and one Owner-enabled Page. Run npm.cmd run video:check. It does not submit jobs. Run one persistent npm.cmd run video:worker on a trusted online host. Polling does not require callbacks.
5. Enable individual stages by adding comma-separated names and restarting the same worker and app. Never switch a live project between providers. For a complete staging rehearsal use scripts,assignment,uploads,render,preview,release,reminders. The worker honors existing local-test, recovery and scheduled pause controls.
6. On Jaucian enable VEO_VIDEO_NOTICES=true only after the handoff API is available. Retain VEO_WORKSPACE_ENABLED, VEO_TELEGRAM_INTAKE_ENABLED, the approved group list, the normal service secret, origin, verified mappings and the current scheduler. Validate with py validate_project.py. Never run a second Telegram consumer or invoke live dispatch by hand.

## Stage behavior

| Stage | Check |
|---|---|
| scripts | Collect the six business fields, create an upload-disabled project, save the public brief, verify Studio hashes, generate or revise the script and require an explicit versioned reply. Keep the personal contact field private. |
| assignment | Preserve active ownership. If unassigned, offer to an eligible Ready seller in readiness order using the intake RPC. Existing Telegram acceptance, expiry and decline rules apply. No sorting by workload, quotas or number of open projects. After acceptance, notify the verified assignee through Jaucian. |
| uploads | In Receipts choose a client and selling staff. The assigned seller may add or edit copy. Every change needs fresh approval. Prepare input and upload raw files at the top level. Choose video alone or video plus a poster. Check files and notes. Submit within 15 minutes with the same three evidence photos. Explicitly mark an unrelated sale as separate. |
| render | A committed Close Deal queues private import and generation even while financial review is pending. This can incur costs if subsequently rejected. Check the snapshot against Drive again, freeze verified copies and compare imported counts and sizes. Hold QA exceptions. |
| preview | Wait for an approved Close Deal and matching active order. Transfer only the exact master to restricted staging, verify its SHA-256, and grant the mapped viewer a copy of the single MP4. Accept APPROVE VIDEO V1 or REVISE plus the changes. Copy-related revisions return to script approval. |
| release | After video approval only the current seller can authorize. Approve outputs only preserves the financial status. Convert to Done Deal and release links to the existing order and waits for both approved Done Deal evidence and current settled facts. Hold or cancel an outstanding settlement request if needed. The final private package contains the accepted video and purchased poster files. Only its folder link goes to the client. |
| reminders | One follow-up after 24 hours for an acknowledged staff task that has not progressed. No extra customer reminder. The dashboard reports the currently displayed list and recent production events. |

## Restricted Drive bridge

The hosted 1.8 jobs contract lacks pre-import inspection and separate viewer grants. This worker therefore handles private Drive metadata, copies and grants through Drive v3. Studio still imports, renders and transfers deliverables. Existing chatbot media indexing is separate.

Use a new My Drive folder owned only by a dedicated integration account. The previously supplied root is unsuitable while anyone with the link is an editor. VEO rejects unverifiable access, public grants and unexpected readers. Never use a shared-drive root or a customer-supplied destination. The configured Studio account must be able to import the private source and upload into the private destination. Confirm those exact paths are supported by the operator's hosted worker before enabling client work.

* VEO_VIDEO_DRIVE_ROOT is the restricted folder ID. Keep a single worker. Each Page folder uses its name and Facebook ID. Private appProperties bind the internal IDs. Name collisions stop instead of merging files. Folders appear on demand.
* VEO_VIDEO_DRIVE_TOKEN_FILE is the absolute path to a private, regularly refreshed OAuth access token file for the dedicated owner. The worker reads it for each job. Use an authorized Google credential provider and a scope permitting file management, copies and grants. No credentials in the repository or Drive.
* VEO_VIDEO_DRIVE_ACCOUNTS is private JSON. Example shape follows. Resolve both identities independently before configuring them. The keys are VEO UUIDs. A Messenger ID is insufficient proof of a Google identity.

```json
{"staff":{"STAFF_UUID":"seller@example.invalid"},"viewers":{"CONTACT_UUID":"verified.viewer@example.invalid"}}
```

The bridge reads the [Drive permissions resource](https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions) and uses [file copies](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/copy) and [permission grants](https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions/create). Keep file names unique. Supported packages require 1–12 clips, up to 100 objects and at most 4 GiB. Enforce Studio's ten-minute source limit during the pilot. A poster also needs an uploaded product photo and Logo.png or Logo.jpg. Check all storage, rights, captions and creative QA reports.

## Recovery and rollout checks

- Once the verified input copies are frozen, the worker removes the seller's input folder grant before import. If raw media changes after submission but before copying, review the files and use **Check updated files and resume**. The original receipt stays linked. Once frozen, changes require separate reconciliation.
- While the worker and uploads stage are running, the worker checks for stale input grants on stopped projects, changed assignments and suspended accounts within its Page scope. Verify removals in Drive if there are worker errors. Staff-owned originals and downloads remain under the uploader's control. Review staff playback, preview and output grants separately.
- A Studio QA path by itself requires playback. The assigned seller checks the exact cut against the Studio report and verifies captions before authorizing a client preview. A failed QA status blocks delivery. Before sending, VEO rechecks the preview checksum or the final folder's file IDs, names, MIME types and hashes. Reconcile any title or content changes in Drive.
- The hosted worker verifies action, request, job and project IDs and caches completed results. Recheck the job before a fresh billable render. Network failures reuse the original receipt. Failed transfers require reconciliation in Studio. A retry must never recreate a sale. Verify imported assets and the exact renderer and QA response against fixtures on the intended provider.
- A timed-out Messenger send is held. Inspect the conversation before an Owner retries a missing message. The automated reply window applies to every send. New versions invalidate earlier acceptance. Stop or pause on reassignment and reconcile existing Drive links. Previously issued grants can remain accessible until removed.
- Make a synthetic order for each release path. Verify denial for an outsider, current seller access, unchanged payment facts on release only, duplicate request behavior, revision isolation, staff change, deleted review, opt-out, upload timeout and wrong folder. Compare normal receipt, non-video intake and salary behavior with the feature disabled.
- To pause, disable Page settings and stop the worker. Disable Jaucian video notices independently. Quarantine outstanding external operations, inspect existing grants and restore the last reviewed application build if necessary. Preserve order, review, command and audit history. Do not drop tables or replay old messages.
