# Local cron instead of Vercel cron

`vercel.json` has an empty `crons` array. The 16 schedule expressions live in `scripts/local-cron/jobs.json`, in UTC. The external runner uses `CRON_SECRET` and waits five seconds past each handler's declared runtime. The runner reads its installed copy at startup. Verify that the matching coordinator is deployed before enabling the runner.

The export worker runs at minutes 08, 18, 28, 38, 48 and 58. It removes expired export files and advances queued exports even when the dashboard is closed. Archive cleanup runs separately at minute 47. Use `npm run cron:configure -- --disable` to stage a new manifest without starting the scheduler.

The event-archive schedule is optional because its archive feature is deployed separately. If that endpoint is unavailable, its failure is recorded and backed off; the other jobs keep their own run state.

The installed Windows task is **VeoBot-Local-Cron**. It runs on this laptop under the current Windows user, starts at sign-in, and is checked every minute. A hidden runner sends authenticated GET requests to the existing website's cron routes, with at most two jobs running at once. A loopback port lock prevents multiple runner processes and releases automatically if a process crashes. Each job is durably admitted before its request; an active job cannot overlap itself, and an uncertain run is not replayed in the same minute after a restart. Errors, `Retry-After`, timeouts and recovery skips are recorded without logging response bodies or secrets.

The laptop must stay awake, connected and signed in for this task to run. Moving the schedule does not move job execution: until the backend migration is complete, these requests still execute the existing Vercel functions and remain subject to their limits. The runner does not bypass a disabled deployment or Vercel account restrictions.

## Current state

See the [December 4 workload audit](workload-audit-2026-12-04.md) for measured recurring work, loaded scheduler changes and backend changes awaiting deployment.

The later [shared scheduler release](smart-scheduler-2026-12-04.md) adds bounded request batching, fresh empty-queue admission hints and five-minute verification sharing. Runtime status reports whether the live backend supports batching and counts actual job HTTP requests since the runner started.

Configuration, credentials and state are private files under `D:\VEO-Local-Cron`. The production website is `https://veoworkspace2.vercel.app`, owned by the `veoworkspace` project in the new account. On December 3, 2026 the missing production environment was restored and redeployed: both the homepage and `/api/auth/providers` returned **200**. The runner was relinked, verified that cloud cron definitions were empty, and resumed scheduled requests to the new domain.

After the website becomes available, the runner checks the linked project's Vercel cron metadata and verifies that the new domain belongs to that project's production environment. It waits if the repository still links to the previous project, cloud schedules are still enabled, or ownership/scheduler state cannot be verified. Deploy this version's `vercel.json` (with `crons: []`) to remove those definitions, or disable Vercel cron in that project's settings. Changing the local file alone does not remove cron definitions from an older live deployment.

The new Vercel project's production environment should use `NEXTAUTH_URL=https://veoworkspace2.vercel.app` and `PUBLIC_APP_URL=https://veoworkspace2.vercel.app`, with the existing private authentication, database, integration and cron secrets. Inspect its server logs to identify the authentication error before changing credentials. Local development can keep `NEXTAUTH_URL=http://localhost:3000`.

## Commands

From the maintained `veobot\tokko-chatbot` directory:

```powershell
npm run cron:status
npm run cron:stop
npm run cron:start
npm run cron:test
```

For a new scheduler installation:

```powershell
npm run cron:configure
npm run cron:install
```

`cron:configure` copies the current `.env.local` cron secret into the private scheduler configuration. It does not print the secret. It does not change any Vercel setting. The actual authorization is checked by the job route; a bad secret produces a recorded failure and backoff.

The runner renews an expiring CLI login through the installed Vercel CLI's `whoami` command before verification. It uses the existing refresh credential, combines simultaneous renewal requests, and never prints credentials. An unavailable renewal or a real project permission error still closes the admission gate. This fixes the December 4 incident where the scheduler stopped after its short-lived access token expired. It does not require granting broader Vercel permissions.

The current Vercel CLI account must be able to read the linked project to verify that cloud scheduling is disabled. Following a project transfer or creation of a replacement project, sign in with its owning Vercel account, link the repository to that project (`npx vercel link`), and set `.env.local`'s `CRON_SECRET` to that project's value. Restart with:

```powershell
npm run cron:stop
node scripts/local-cron/configure.mjs --relink --enable
npm run cron:start
```

When updating an existing scheduler from the previous domain, stop it before running `cron:configure`. Configuration migrates the stopped scheduler's domain while retaining its credentials and saved job state; project ownership is checked again before any job request.

Commands with configuration flags invoke Node directly because some Windows PowerShell/npm combinations drop forwarded flags.

To move job execution to the laptop **after** the full production backend migration is accepted:

```powershell
npm run cron:stop
node scripts/local-cron/configure.mjs --loopback --enable
npm run cron:start
```

This mode requires the production server configuration's `phase` to be `production` and targets its fixed loopback application port. Use one scheduler owner; do not enable the separate prepared production runner at the same time. The isolated local-test pilot keeps all schedules disabled.

Run state is in `state.json`; the most recent heartbeat and admission gate are in `status.json`. Skipped/disabled/recovery work is marked `skipped`, not successful. The scheduler skips missed intervals during sleep or downtime and lets durable application queues recover pending work. It does not bulk replay customer-facing jobs.

A chatbot response with reason `workspace_mode` is rechecked after five minutes, including when an older backend omits a Retry-After header. Enabled chatbot work retains the existing minute schedule. After enabling the feature, automatic detection can take up to five minutes. The health job's automatic backoff is limited to one minute; the limit also corrects older persisted automatic delays on reload, while known provider Retry-After deadlines are preserved.

The Windows task runs without saving a Windows password and does not run while the user is signed out. It uses Task Scheduler's `IgnoreNew` policy plus the runner lock, and restarts after failure. `cron:stop` disables future admissions and asks the runner to abort its in-flight HTTP requests; a request already committed by the server remains committed.

References: [Vercel cron usage and pricing](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing), [Vercel cron management](https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs), [Windows scheduled-task settings](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasksettingsset).
