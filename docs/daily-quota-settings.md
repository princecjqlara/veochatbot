# Daily quota and commission settings

Open **Workspace → Capacity & Quotas → Daily quota and commission**. Managers can change selling staff in their branch; team leaders and owners can change selling managers and members in their branches. A higher supervisor must change a manager's own settings. Inactive supervisors and disabled logins cannot save.

Select an employee and Philippine date, then enter a quota (0–10000) and/or a whole base commission percentage (0–100). Blank restores the normal rule for that field. Zero is an explicit override. The quota applies equally to Closed and Done Deals. An automatic qualified rate still requires at least one of each when quota is zero. The daily base percentage replaces the normal 35%/40% rule; approved per-order incentives remain additional. Dates run from employment start/launch to 31 days ahead, or departure for former staff.

Every save requires a reason. The editor shows the last ten changes for that employee/date. Saved versions reject concurrent stale edits; request IDs make unchanged retries idempotent. Clearing overrides retains the version. Automatic quota workers cannot erase dated overrides.

Overrides are stored separately from frozen planning and payroll snapshots. Salary, receipt commission, Page allocations and calendar order values use the same effective daily targets/rates. Completed-date corrections enter the existing bounded salary reconciliation queue and create adjustments without replacing original payroll rows or payments. Existing reports may need Refresh; the calendar keeps its hourly snapshot until a manual or scheduled refresh.

Deploy migration `202611270001_veo_daily_quota_settings.sql` before the UI. Run `node scripts/release-daily-quota-settings.mjs` for a rollback-only preflight, then `--apply` for the narrow migration. It verifies the recovery project, fingerprints the migration, checks service-only privileges and preserves business/payroll row counts. No staff overrides are created by the migration.
