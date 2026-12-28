# Automatic database placement checks

The Windows task **VEO-Three-Peer-Plan** checks the three databases daily at 04:11 Manila time. It uses the signed-in user's local checkout, trusted CA and ignored environment file. The machine needs a network connection and an interactive sign-in. Missed runs start when available. Two retries are scheduled 15 minutes apart. The job does not call Vercel, send messages or trigger other application jobs.

## What runs automatically

1. Check the history transfer lock without acquiring it. Defer on a pending transfer journal, unsafe resource pressure or incompatible archive inventory. All measurement transactions are read-only.
2. Read the six private lists in each peer's `veo_placement.planned_slots`. Reassemble the 1,024 contact slots and the five support maps. Verify the pinned plan fingerprint, permissions and one owner per slot.
3. Measure the current data against those fixed assignments. Independently compute a new candidate. Keep both separate from the live routing tables. Flag capacity at the project's optional-work limit. Recommend a new placement review after two consecutive Manila dates with the same metric more than 5% from its mean and over two records away. A repeated sample on one day does not count as another day.
4. Check schema compatibility, unresolved history, missing links, routing generations and the simulation flag. Build a non-executable worklist. Rank initial review slots for Databases 2 and 3 by low activity, excluding pinned and financial slots. These filters do not prove a slot can be transferred.
5. Publish aggregate status locally. Failures update the attempt file and preserve the last successful measurement. No live customer writes, moves, deletions or route changes are available through this task.
6. After a successful measurement, run an isolated transfer rehearsal when the last successful proof is at least seven days old, the plan or table count changes, or a proof is missing. Read column and relationship metadata, close the read-only database connection and build three in-memory PostgreSQL instances. Generate synthetic records in the proposed review slots. Verify staging, retries, payments, local referential integrity and single-copy cleanup. Save the result in `rehearsal.json`. An error in this step fails the scheduled run while retaining the measurement. See [peer runtime and release limits](three-peer-runtime.md).

The existing **VEO-Verified-History-Offload** task continues independently every ten minutes. It can move eligible completed history under its existing checks. See [history placement](contact-history-placement.md) and [remaining cutover work](three-peer-plan.md).

## Operator checks

From the VEO app checkout on the trusted host, use Windows PowerShell.

```powershell
Get-ScheduledTask -TaskName VEO-Three-Peer-Plan,VEO-Verified-History-Offload | Get-ScheduledTaskInfo |
    Select-Object TaskName,LastRunTime,LastTaskResult,NextRunTime
Get-ChildItem "$env:LOCALAPPDATA/VEO-Recovery/*/three-peer/status.json" |
    ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json }
```

A zero exit code means measurement succeeded. Check `state`, `checkedAt`, `gate.reasons` and `serving`. In the same directory, `latest.json` holds the last good result, `candidate.json` the independent simulation and `worklist.json` the proposed sequence. Match `measuredAt` across files. Investigate a failed or interrupted run or a successful measurement older than 26 hours. Re-run with `Start-ScheduledTask -TaskName VEO-Three-Peer-Plan`. The run depends on this checkout containing the automation scripts, Node 22.14 or compatible and installed dependencies.

## Preparation and recovery

The one-time `scripts/three-peer/prepare.mjs` bootstrap uses the fingerprint of the December 28 proposal. The input comes from a saved map in the trusted recovery directory or the original local proposal. The script will not accept a newly generated plan with a different fingerprint. With no arguments it rolls the schema preparation back. Only `--prepare` commits the private slot arrays. It never updates an existing array. A partial commit leaves inert metadata. Re-run with the same map to verify or fill missing peers. If an existing list or grant differs, investigate it before proceeding. Keep the private map backup with the other recovery files.

The installer `scripts/three-peer/install.ps1` refuses to overwrite another task. Use it only when the scheduled task is absent. The optional Vercel check `node scripts/verify-veo-vercel.mjs --three-peer` verifies the production variable names and secret classifications for both readers without decrypting values. A full rollout also needs actual authenticated read tests and the application gates described in the implementation plan.
