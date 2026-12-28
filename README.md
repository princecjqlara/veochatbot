# VeoBot - Facebook Page Management

VEO collects Facebook Page inquiries, tracks sales and verified payments, and helps staff follow up with individual customers.

## Video orders

See [Video orders and Studio setup](docs/video-production.md) for script approval, assignment, staff uploads, video revisions and payment reminders. Studio manages Drive. VEO gives the assigned staff member the resource link and sends the customer the separate output link when Studio finishes.

## Service orders and subscriptions

Open Receipts and choose **New service / subscription**. Select the client and seller, describe the service, then enter the price and start date. **Service first** creates an unpaid order. It creates no receipt, payment or commission. As with other orders, creating one can stop automated sales follow-ups for the client.

For a subscription enter a monthly rate and a duration of 1 to 120 months. **Bill each month** creates the first invoice only. Reopen the same client and seller in New service / subscription to create the next month when needed. Each billing date follows the original start day, capped at the end of shorter months. **Bill entire term** creates one order for the monthly rate multiplied by the duration. Neither option charges a card or automatically renews.

Choose **Down payment** or **Full payment** to open receipt entry after saving the order. If a payment arrives later, use **Record a payment** and link the existing order. The existing photo requirements and approval rules still apply. Use Done Deal for the remaining balance after an approved deposit. Check the linked order before retrying a failed receipt.

The database migration is `202612270001_veo_service_orders.sql`. Verify it with `node --env-file=.env.local scripts/install-service-orders.mjs verify` using the trusted CA bundle. The migration adds a service-only order function and a terms table. It leaves earlier orders untouched.

For the isolated Windows PostgreSQL/PostgREST pilot, see [Local laptop pilot](docs/local-laptop-pilot.md). It uses separate local services and does not switch the production backend.

For keeping the same Vercel address while moving the backend onto a laptop, see [Laptop production preparation](docs/laptop-production.md). The protected gateway, routing package and local scheduler are prepared separately from the sample pilot; migration is still gated by the readiness report.

Recurring jobs use [local Windows cron](docs/local-cron.md), with their timings in `scripts/local-cron/jobs.json`. `vercel.json` registers no Vercel schedules. Check the laptop runner with `npm run cron:status`.

## Full application release checks

The hosted [database verification guide](docs/restored-database-verification.md) covers the paused workspace, receipt provenance and the checks to run before resuming jobs.

Use Node 22 and `npm ci` from this directory. Run `npm run check:release` to compare route files, job paths and literal database calls with the local migration plan. A match establishes that the source contains a definition. Use a separate staging database to verify installed signatures, permissions and runtime behavior.

Run `npm run lint`, `npm run test:node` and `npm test -- --pool=forks --maxWorkers=1 --minWorkers=1 --testTimeout=30000 --hookTimeout=120000` for the wider suite. The full Vercel build runs the focused regression gate, type checks, production build and a comparison of all API routes with the generated manifest. The frontend-only laptop package has its own build and routes APIs to an external origin.

The chatbot includes a per-Page RAG knowledge base for grounding replies in business information and uploaded photos/videos.

<!-- Last updated for Vercel deployment - Redeploy trigger -->

## Features

- 🔐 Facebook OAuth authentication
- 📱 Connect and manage multiple Facebook Pages
- Contact history, tagging and collection health
- 🏷️ Tag management for organizing contacts
- Individual replies from the 7-day follow-up queue
- 🔄 Automatic contact synchronization via webhooks
- 📊 Dashboard with statistics and insights

## Tech Stack

- **Framework:** Next.js 15.5.29 (App Router)
- **Authentication:** NextAuth.js
- **Database:** Supabase
- **Styling:** Tailwind CSS
- **Icons:** Lucide React

## Getting Started

### Prerequisites

- Node.js 22
- npm
- Supabase account
- Facebook App credentials

### Installation

1. Clone the repository:
```bash
git clone https://github.com/princecjqlara/veochatbot.git
cd veochatbot
```

2. Install dependencies:
```bash
npm ci
```

3. Set up environment variables:
Create a `.env` file in the root directory:
```env
# NextAuth
NEXTAUTH_URL=http://localhost:3000
NEXTAUTH_SECRET=your-secret-key

# Facebook OAuth
FACEBOOK_CLIENT_ID=1303511521581652
FACEBOOK_CLIENT_SECRET=your-veo-app-secret
FACEBOOK_APP_SECRET=your-veo-app-secret

# Supabase
NEXT_PUBLIC_SUPABASE_URL=your-supabase-url
NEXT_PUBLIC_SUPABASE_ANON_KEY=your-supabase-anon-key
SUPABASE_SERVICE_ROLE_KEY=your-supabase-service-role-key

# AI chatbot
OPENROUTER_API_KEY=your-openrouter-api-key
OPENROUTER_MODEL=openai/gpt-6-luna
OPENROUTER_EMBEDDING_MODEL=openai/text-embedding-3-small
OPENROUTER_MULTIMODAL_MODEL=google/gemini-3.8-flash
CHATBOT_RAG_MATCH_THRESHOLD=0.35

# Optional private Google Drive indexing. Public-link folders need no credentials.
GOOGLE_DRIVE_SERVICE_ACCOUNT_EMAIL=drive-reader@your-project.iam.gserviceaccount.com
GOOGLE_DRIVE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
# GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON={"type":"service_account",...}

TELEGRAM_BOT_TOKEN=
TELEGRAM_WEBHOOK_SECRET=replace-with-a-random-secret-token
TELEGRAM_MEDIA_ROUTES={"-1001234567890":"00000000-0000-4000-8000-000000000000"}

```

For balanced pricing tests, multiple package offers, promotional follow-up sequences, and conversion dashboards, see [Pricing packages and experiments](docs/pricing-experiments-2026-10-22.md). Apply its additive migration before using **Pricing Packages** in the dashboard.

For adaptive first-day chatbot timing, follow [the migration and rollout instructions](docs/first-day-follow-up-timing-2026-10-22.md). Apply the additive migration before deployment, then activate the timing mode after the updated application is ready.

For GPT-6 Luna, apply `supabase/migrations/202611020001_chatbot_gpt6_luna.sql` and set the host's `OPENROUTER_MODEL` to `openai/gpt-6-luna`. The migration updates Page configurations using the previous DeepSeek default and preserves other model selections.

Apply `supabase/migrations/202611030001_chatbot_pricing_control.sql` before deploying the shared **Pricing ON/OFF** control. It applies to every conversation flow without changing the selected flow or model. OFF blocks catalog prices, deposits, balances and revision amounts in replies and follow-ups, and cancels queued pricing promotions when processed. Existing optional-assistant pricing OFF settings remain effective. The migration preserves existing pricing behavior; change the shared switch in **AI Chatbot** to disable pricing for a Page.

For Meta lead-stage mirroring and additive smart history tags, apply `supabase/migrations/202611020002_messenger_stage_history.sql` before deployment. See [Messenger stage history and sync](docs/messenger-stage-history.md) for stage ordering, Page coverage and connection requirements.

### Telegram group media bridge

VeoBot can automatically import supported photos and videos from approved Telegram groups into a Page's chatbot media library and RAG knowledge.

1. Create a bot with BotFather and add it to the source group. Make the bot an administrator or disable privacy mode so it receives group media messages.
2. Set `TELEGRAM_BOT_TOKEN` and generate a random `TELEGRAM_WEBHOOK_SECRET` containing only letters, numbers, `_`, and `-`.
3. Set `TELEGRAM_MEDIA_ROUTES` to a JSON object whose keys are Telegram chat IDs and values are VeoBot Page UUIDs. Only mapped groups are accepted.
4. Register the webhook after the public app URL is available:

```bash
curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://YOUR_DOMAIN/api/telegram/webhook","secret_token":"YOUR_TELEGRAM_WEBHOOK_SECRET","allowed_updates":["message","channel_post"]}'
```

The bridge accepts the same formats as the chatbot media library and enforces its configured per-file limit. Telegram `file_unique_id` values provide duplicate protection. Files are stored privately in Supabase, analyzed, indexed, and made available for relevant Messenger replies.

5. Set up the database:
Run the SQL schema from `database/schema.sql` in your Supabase SQL editor.
Then run `database/migration_database_retention.sql` to install bounded campaign-history retention and automatic database maintenance.
For production, also run `database/migration_database_control_plane.sql` to add schema-version tracking, database health snapshots, integrity constraints, and maintenance observability.
Run `database/migration_conversation_export_jobs.sql` to enable durable background conversation exports and the Exports download page.
For compressed completed-event history in the current Supabase project, follow [the archive implementation and release instructions](docs/completed-event-archives.txt). Keep `VEO_EVENT_ARCHIVE_ENABLED=false` until local validation, the live pilot, private-copy restore checks and the database rollout gate pass.
Run `supabase/migrations/202610140001_chatbot_page_safeguards.sql` before deploying the chatbot Page safeguards. The existing follow-up cron checks webhook subscriptions and retries missing outcome tags on each enabled Page in rotation. Paginated history scans retain their original start time so edits made during a scan are checked on the next pass.
Run `database/migration_chatbot.sql` to install per-Page chatbot settings, reply idempotency, and chatbot message attribution.
Existing Supabase projects should apply `supabase/migrations/202609210003_chatbot_knowledge_rag.sql` to add the pgvector knowledge base. The main `database/schema.sql` already includes it for fresh installations.
Apply `supabase/migrations/202609210004_chatbot_sales_flow.sql` after it to add seven-day contact state, collected lead details, split-message settings, and durable stop reasons.
Apply `supabase/migrations/202609210005_chatbot_media_rag.sql` next to add page-scoped photo/video assets linked to RAG.
Apply `supabase/migrations/202609210006_chatbot_natural_bubbles.sql` and `202609210007_chatbot_rules_and_detail_target.sql` to enable automatic bubble counts, percentage-based detail targets, and per-Page allowed/prohibited behavior rules.
Apply `supabase/migrations/202609210008_chatbot_follow_up_scheduler.sql` to add durable first-day and best-time follow-up jobs, optional follow-up media, and day 2–7 utility-template settings.
Apply `supabase/migrations/202609210009_chatbot_human_agent_drafts.sql` next, then `202609210010_chatbot_ai_follow_up_content.sql` to add per-Page AI follow-up instructions and RAG-selected media on individual follow-up jobs.
Keep migration 202609220001 in historical order. The current worker treats pending legacy human-agent jobs as staff drafts.
Apply `supabase/migrations/202609230001_chatbot_drive_folders.sql` to add Page-scoped Google Drive media folders that the chatbot can retrieve and share using personalized Messenger buttons.
Apply `supabase/migrations/202609240001_chatbot_drive_files.sql` and `202609240002_disable_drive_folder_fallback.sql` to index individual Drive images/videos and prevent the bot from sending an entire folder as a fallback.
Apply `supabase/migrations/202609240003_chatbot_media_source_paths.sql` to preserve uploaded folder/file paths for AI retrieval.
Apply `supabase/migrations/202609240004_chatbot_drive_file_paths.sql` to preserve public Drive folder categories while indexing link-only media.
Apply `supabase/migrations/202609250001_chatbot_live_trial.sql` to enable a safe one-contact Messenger trial mode and contact-specific reset controls.
Apply `supabase/migrations/202609280001_chatbot_interruption_log.sql` to audit which VeoBot team member manually messaged a contact while the chatbot was still collecting details.
High-volume installations can then run `database/migration_compact_contact_interactions.sql` and its finalize migration to replace unbounded raw interaction events with compatible hourly counters.

### Messaging and business records

The seven-day window governs individual Messenger replies. It does not expire customer records, inquiry attribution, calendar totals, payment history, salaries, orders or audit trails. Business Insights reports recorded amounts and outstanding balances. Cash collected, contracted sales and net profit are distinct measures. Reconcile advertising, payroll and other costs before calculating profit.

Campaign creation, mass delivery and recurring campaign senders are retired. Old bookmarks open individual follow-ups. The read-only history and cancellation endpoints remain available. Legacy campaign data stays in place. No historical campaign is resumed by the follow-up worker.

6. Run the development server:
```bash
npm run dev
```

7. Open [http://localhost:3000](http://localhost:3000) in your browser.

### Add chatbot knowledge

1. Open **Dashboard → AI Chatbot** and select a Facebook Page.
2. In **Knowledge base**, paste business information or load a `.txt`, `.md`, `.csv`, or `.json` file (up to 1 MB / 100,000 characters).
3. Give it a title and click **Add to knowledge base**. VeoBot chunks and embeds the text automatically.
4. Keep **Use knowledge base (RAG)** enabled, save the chatbot settings, and use **Test chatbot** to verify the answer and its matched sources.

Knowledge and retrieval are isolated by Page. Deleting a source also removes its stored vector chunks.

### Add chatbot photos and videos

1. In **Dashboard → AI Chatbot**, select the Facebook Page that owns the media.
2. Under **Photos and videos**, choose individual files or **Choose entire folder**. VeoBot preserves folder/file names, accepts up to 100 supported media files per batch and up to 50 MB per file, then adds every file to Page-scoped RAG.
3. Click **Upload and auto-RAG**. VeoBot stores the file privately, analyzes its visual/spoken content with the configured multimodal model, and indexes the analysis in that Page's knowledge base.
4. When the retrieved media is directly relevant, the bot can send one linked image or video after its text reply. The model can only select media returned by page-scoped RAG.

One VeoBot installation can operate all connected Pages. Each Page has separate instructions, on/off state, knowledge, media, contact state, and Page name in its AI context; use the Page selector to configure or disable them independently.

### Add large Google Drive media folders

1. Set the root folder and nested content to **Anyone with the link → Viewer**.
2. In **Dashboard → AI Chatbot → Knowledge**, enter the folder name, shared folder link, customer-facing button text, and guidance describing the samples and when each kind should be shared.
3. Click **Add folder to chatbot**, or **Sync files** for an existing folder. VeoBot recursively reads the public folder index and stores only filenames, folder categories, thumbnails, direct links and RAG embeddings. Video binaries remain in Google Drive.
4. When a sample is relevant, the bot selects only the matching file. One result appears as a single Messenger card; multiple results appear as a swipeable carousel. The whole folder is never sent as a fallback.

Public folders require no Google API or service-account credentials. For a private folder, configure the optional service-account variables and share the folder with that account as Viewer.

This approach supports files larger than Messenger's attachment ceiling because Messenger sends a link button to the selected Drive file rather than uploading it as a native attachment.

### Upload media folders without Google Drive

Use **Dashboard → AI Chatbot → Knowledge → Photos and videos → Choose entire folder** for the recommended no-Google setup. Files are stored privately in the existing Supabase Storage project. Folder paths, filenames, shared guidance and optional visual analysis are indexed so the bot selects only relevant files. A single match is sent as one Messenger card; multiple matches are sent as a carousel. Card buttons use a stable VeoBot URL that creates a short-lived private Storage link when opened.

Set `PUBLIC_APP_URL` to the public HTTPS application origin in production. It defaults to `NEXTAUTH_URL` when omitted.

### Configure the sales conversation flow

The **AI Chatbot** page also supports a controlled lead-qualification flow:

- Add a follow-up prompt that explains how the bot should qualify the customer.
- List the details to collect, one per line. VeoBot remembers values already provided and asks for one missing item at a time.
- Set a collection target from 1–100%. For example, 40% with five listed details stops collection after two are received, using the list order as priority.
- Add explicit **Bot should** and **Bot should not** rules for tone, allowed actions, prohibited claims, discount limits, and handoff behavior.
- Enable natural message bubbles to let VeoBot choose however many short Messenger messages the reply naturally needs, with no fixed bubble-count cap.
- Choose automatic stop rules for completed details, opt-out requests, purchase refusals, Meta Qualified / Not Qualified / Converted stages, and Messenger order creation.
- Automated follow-ups require a customer message less than 24 hours old. A one-minute margin allows for delivery. Page activity never extends the deadline.
- Days 2 through 7 can produce staff drafts. Review the latest customer inquiry, edit the reply and send individually only for unresolved support. The Human Agent tag requires appropriate Meta access. Do not use it for promotional messages.
- Use **AI follow-up instructions** to describe how every follow-up should be written and when the AI should include retrieved media, such as previous work, product photos, testimonials, or promotional videos. Each job is generated from that contact's own conversation and Page-scoped RAG context.
- Select an uploaded photo or video to attach to the first eligible first-day follow-up.
- The reply window ends seven days after the customer's latest message, with a one-minute safety margin. Wait for a new inbound message before resuming. See [Meta Messenger messaging rules](https://developers.facebook.com/docs/messenger-platform/send-messages/).
- The scheduled chatbot worker checks for handoffs before delivery. Keep background scheduling paused during maintenance.

## Facebook Setup

See `FACEBOOK_SETUP.md` for detailed instructions on setting up Facebook OAuth and webhooks.

## Project Structure

```
src/
├── app/
│   ├── api/              # API routes
│   ├── dashboard/       # Dashboard pages
│   ├── error.tsx        # Error boundary
│   ├── global-error.tsx # Global error boundary
│   └── not-found.tsx   # 404 page
├── components/          # React components
├── lib/                 # Utility functions
└── types/               # TypeScript types
```

## Development

- `npm run dev` - Start development server
- `npm run build` - Build for production
- `npm start` - Start production server
- `npm run lint` - Run ESLint

## Deployment

Production runs at https://veoworkspace2.vercel.app. The Vercel project `veoworkspace` deploys the `main` branch of `princecjqlara/veochatbot`. The dashboard uses VEO account sign-in. Page connections use the primary VEO Meta app, ID `1303511521581652`.

See [production domain configuration](docs/production-domain.md) for authentication and webhook URLs and [local cron setup](docs/local-cron.md) for scheduled jobs.

## License

Private project

## Repository

https://github.com/princecjqlara/veochatbot

