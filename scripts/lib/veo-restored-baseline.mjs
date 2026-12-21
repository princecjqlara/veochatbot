import { digest, migrationFingerprintMatches, VEO_RECOVERY_PROJECT } from './database-migration-safety.mjs';

// Read-only inventory of the Dec 2026 restored workspace, never installation authority.
// Preserve the old project's receipts and report missing historical evidence separately.
export const RESTORED_PROJECT = 'fxjqwcqeyjfrfnkavjqc';
const baselineHash = 'ac90bb8dbea107510dc40f3f12cf201b45e378f4a3ac761a4d7e00976f12cbf1';
const functionHash = '11e151fd51a6c09f90b1f000843b9639ee9a912b9ee2b10c5de88ea24cdea915';
// Calculated from the restored catalog with only the verified projection hook added.
const reportingFunctionHash = '5806750534511b3215c7790b5393ed20538a0a13a62deafba628eb4e6731b236';
const denseFunctionHash = 'a0e8563b29bdf527cd95e38f81a356a904c81eec7fb64f6127899a0c20cbd931';
const observedFiles = new Set([
    '202612020002_veo_completed_event_archives.sql',
    '202612030003_veo_salary_daily_seed.sql',
    '202612040001_veo_scheduler_work_probe.sql',
    '202612040002_veo_scheduler_health_snapshot.sql',
    '202612110001_veo_head_calendar_archive.sql',
    '202612110001_veo_workspace_domain.sql',
    '202612110002_veo_head_calendar_14_days.sql'
]);

export const restoredCatalogQuery = `SELECT
 (SELECT count(*)=3 FROM pg_trigger WHERE tgname IN ('veo_archive_replay_guard','veo_archive_export_guard','veo_calendar_skip_archived') AND tgenabled='O') AS archive_triggers,
 (SELECT count(*)=2 FROM pg_policies WHERE schemaname='storage' AND policyname='veo_event_archive_private' AND permissive='RESTRICTIVE') AS archive_policies,
 (SELECT count(*)=4 FROM pg_tables WHERE schemaname='app_private' AND tablename IN ('veo_event_archives','veo_event_archive_pages','veo_event_archive_keys','veo_event_archive_control')) AS archive_tables,
 EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('app_private.veo_salary_seed_state') AND confrelid=to_regclass('public.veo_accounts') AND confdeltype='c') AS salary_seed,
 EXISTS(SELECT 1 FROM pg_class WHERE oid=to_regclass('app_private.veo_calendar_archived_keys') AND relrowsecurity) AS calendar_keys,
 NOT EXISTS(SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace AND (starts_with(proname,'veo_telegram_intake') OR starts_with(proname,'veo_intake_notice')) AND (prosrc LIKE '%veochatbot.vercel.app%' OR prosrc LIKE '%veosystem.vercel.app%' OR prosrc LIKE '%Open Tokko%')) AS workspace_domain,
 (SELECT encode(sha256(convert_to(string_agg(proname||':'||oidvectortypes(proargtypes)||':'||replace(prosrc,chr(13),''),chr(10) ORDER BY proname COLLATE "C",oidvectortypes(proargtypes) COLLATE "C"),'UTF8')),'hex')
 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN ('veo_maintenance','veo_scheduler_work','veo_scheduler_health_snapshot','veo_head_calendar_batch','veo_event_archive_begin','veo_event_archive_prepare','veo_event_archive_commit','veo_event_archive_next','veo_event_archive_versions','veo_event_archive_finish','veo_event_archive_abort','veo_event_archive_record')) AS functions`;

export function migrationInventory(plan, records, project, evidence = {}) {
    const baseline = plan.filter(m => m.name < '202612110003' && !m.name.startsWith('202612080001'));
    const hash = digest(JSON.stringify(baseline.map(m => [m.name, m.compatibleSha256?.[0]])));
    const restored = project === RESTORED_PROJECT && hash === baselineHash;
    const oldFiles = new Set(baseline.map(m => m.name));
    const reporting = plan.find(m => m.name === '202612150005_veo_history_reporting.sql');
    const hasReporting = reporting && records.some(r => r.filename === reporting.name && migrationFingerprintMatches(r,reporting,project));
    const dense = plan.find(m => m.name === '202612150015_veo_dense_archive_batches.sql');
    const hasDense = dense && records.some(r => r.filename === dense.name && migrationFingerprintMatches(r,dense,project));
    const calendar = plan.find(m => m.name === '202612150027_veo_calendar_history.sql');
    const linked = calendar && records.some(r => r.filename === calendar.name && migrationFingerprintMatches(r,calendar,project));
    const earlierEchoes = plan.find(m => m.name === '202612190001_veo_archive_completed_echoes.sql');
    const hasEchoes = earlierEchoes && records.some(r => r.filename === earlierEchoes.name && migrationFingerprintMatches(r,earlierEchoes,project));
    const functionSet = linked && hasDense && hasEchoes ? '46a89e3e10c3eed1dfe64a5d84df3ab47c56e02e25e005caaaf6722fc728fc7d'
        : linked && hasDense ? '5470ba39c51f22071ac854b69d792a8154afb9dbe71d6a2b4fd979323d31b214'
        : hasDense ? denseFunctionHash : hasReporting ? reportingFunctionHash : functionHash;
    const observed = restored && (!hasDense || hasReporting) && evidence.functions === functionSet &&
        ['archive_triggers','archive_policies','archive_tables','salary_seed','calendar_keys','workspace_domain']
            .every(key => evidence[key] === true);
    const byFile = new Map(records.map(r => [r.filename, r]));
    const failures = [], verifiedBySchema = [];
    let inherited = 0, native = 0;
    for (const item of plan) {
        const row = byFile.get(item.name);
        if (migrationFingerprintMatches(row, item, project)) native++;
        else if (restored && oldFiles.has(item.name) && !observedFiles.has(item.name) &&
            migrationFingerprintMatches(row, item, VEO_RECOVERY_PROJECT)) inherited++;
        else if (!row && observed && observedFiles.has(item.name)) verifiedBySchema.push(item.name);
        else failures.push(item.name);
        byFile.delete(item.name);
    }
    for (const name of byFile.keys()) failures.push(name);
    return { native, inherited, verifiedBySchema, failures };
}
