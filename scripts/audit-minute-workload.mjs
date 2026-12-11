// Bounded, read-only audit. No job endpoints, metric writes or integrations run.
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';
import { loadConfig as cronConfig, ROOT as CRON_ROOT } from './local-cron/config.mjs';
import { ROOT, writeJson } from './laptop-production/config.mjs';

const argument = process.argv.slice(2);
if (argument.some(value => !/^--observe-seconds=\d+$/.test(value)) || argument.length > 1) throw Error('Use --observe-seconds=0..300');
const seconds = argument.length ? Number(argument[0].split('=')[1]) : 120;
if (seconds > 300) throw Error('Observation must stay bounded');
const env = parseEnv((await fs.readFile('.env.local', 'utf8')).replace(/^\uFEFF/, ''));
const target = assertProjectCredentials(env, 'mjuluaqrvbnycisnarzi');
const stamp = new Date().toISOString().replace(/\D/g, '');
const directory = path.join(ROOT, 'evidence', 'minute-workload-' + stamp);
await fs.mkdir(directory, { recursive: true });
const report = { at: new Date().toISOString(), readOnly: true, jobEndpointsInvoked: 0,
    businessWrites: 0, providerChanges: 0, sourceProject: target.project, directory, snapshots: [], errors: {} };
const hash = value => createHash('sha256').update(value).digest('hex');
const db = new pg.Client({ connectionString: env.DATABASE_POOLER_URL_6543 || target.connectionString,
    ssl: { rejectUnauthorized: false }, application_name: 'veo-minute-audit-read-only', connectionTimeoutMillis: 8000, query_timeout: 6000 });
db.on('error', () => {});
async function read(label, sql, params = []) {
    const started = performance.now();
    try {
        // Pin every read-only transaction even when using a transaction pooler.
        await db.query('BEGIN READ ONLY');
        await db.query("SET LOCAL statement_timeout='2s'; SET LOCAL lock_timeout='200ms'; SET LOCAL work_mem='1MB'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0");
        const result = await db.query(sql, params); await db.query('COMMIT');
        return { elapsedMs: Math.round(performance.now() - started), rows: result.rows };
    } catch (error) {
        await db.query('ROLLBACK').catch(() => {});
        report.errors[label] = error.code || error.name;
        return { elapsedMs: Math.round(performance.now() - started), rows: [], error: error.code || error.name };
    }
}
async function scheduler() {
    const state = JSON.parse(await fs.readFile(path.join(CRON_ROOT, 'state.json'), 'utf8'));
    const status = JSON.parse(await fs.readFile(path.join(CRON_ROOT, 'status.json'), 'utf8'));
    return { state: status.state, target: status.target, heartbeatAt: status.heartbeatAt, gate: status.gate,
        jobs: Object.entries(state.jobs || {}).map(([route, value]) => ({ route, status: value.status, httpStatus: value.httpStatus,
            failures: value.failures, reason: value.reason, startedAt: value.startedAt, finishedAt: value.finishedAt,
            elapsedMs: value.finishedAt ? Date.parse(value.finishedAt) - Date.parse(value.startedAt) : null })) };
}
async function sample(extension) {
    const value = { at: new Date().toISOString(), scheduler: await scheduler() };
    value.database = await read('database', `SELECT stats_reset,xact_commit,xact_rollback,blks_read,blks_hit,temp_files,temp_bytes,deadlocks
        FROM pg_stat_database WHERE datname=current_database()`);
    value.functions = await read('functions', `SELECT schemaname,funcname,calls,total_time,self_time
        FROM pg_stat_user_functions WHERE schemaname IN('public','app_private') ORDER BY self_time DESC LIMIT 150`);
    value.tables = await read('tables', `SELECT schemaname,relname,n_live_tup,n_dead_tup,seq_scan,seq_tup_read,idx_scan,n_tup_ins,n_tup_upd,n_tup_del
        FROM pg_stat_user_tables WHERE schemaname IN('public','app_private') ORDER BY seq_tup_read DESC LIMIT 120`);
    value.activity = await read('activity', `SELECT application_name,state,wait_event_type,wait_event,count(*)::int sessions,
        max(extract(epoch FROM clock_timestamp()-query_start))::numeric(12,2) max_query_seconds
        FROM pg_stat_activity WHERE pid<>pg_backend_pid() GROUP BY 1,2,3,4 ORDER BY sessions DESC LIMIT 30`);
    if (extension) {
        value.statementReset = await read('statement-reset', `SELECT stats_reset FROM "${extension}".pg_stat_statements_info`);
        const statements = await read('statements', `SELECT queryid::text,toplevel,calls,total_exec_time,mean_exec_time,rows,shared_blks_hit,shared_blks_read,temp_blks_written,query
            FROM "${extension}".pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
            AND query !~* 'pg_stat_|pg_settings|pg_proc|information_schema' ORDER BY total_exec_time DESC LIMIT 180`);
        value.statements = { ...statements, rows: statements.rows.map(({ query, ...row }) => ({ ...row, queryHash: hash(query),
            sql: query.replace(/\$([a-zA-Z_]\w*)?\$[\s\S]*?\$\1\$/g, '<body>').replace(/'(?:''|[^'])*'/g, "'?'").slice(0, 2500) })) };
    }
    report.snapshots.push(value); await writeJson(path.join(directory, 'audit.json'), report);
    console.log(JSON.stringify({ sample: report.snapshots.length, at: value.at, scheduler: value.scheduler.state,
        gate: value.scheduler.gate, functionRows: value.functions.rows.length, statementRows: value.statements?.rows.length, errors: report.errors }));
}
try {
    const config = await cronConfig(); report.schedulerConfigured = { mode: config.mode, enabled: config.enabled, project: config.project };
    report.sourceManifest = JSON.parse(await fs.readFile('scripts/local-cron/jobs.json', 'utf8'));
    report.installedManifest = JSON.parse(await fs.readFile(path.join(CRON_ROOT, 'jobs.json'), 'utf8'));
    await db.connect();
    report.settings = await read('settings', "SELECT current_setting('transaction_read_only') read_only,current_setting('track_functions') track_functions,pg_database_size(current_database())::text database_bytes");
    report.health = await read('health', 'SELECT public.veo_storage_status() value');
    report.appliedFixes = await read('fixes', `SELECT to_regclass('app_private.veo_salary_seed_state') IS NOT NULL salary_checkpoint_table,
        to_regprocedure('public.veo_ingest_events(jsonb)') IS NOT NULL batch_ingest_function,
        (SELECT strpos(prosrc,'app_private.veo_salary_seed_state')>0 FROM pg_proc WHERE oid='public.veo_maintenance()'::regprocedure) salary_seed_patch`);
    report.maintenance = await read('maintenance', 'SELECT phase,next_run_at,leased_until,last_succeeded_at,consecutive_failures FROM app_private.veo_maintenance_phases');
    report.queues = {};
    for (const [label, sql] of Object.entries({
        events: `SELECT (SELECT reltuples::bigint FROM pg_class WHERE oid='public.veo_event_inbox'::regclass) estimated_total,
            (SELECT count(*)::int FROM(SELECT 1 FROM public.veo_event_inbox WHERE status<>'done' LIMIT 10001) pending) pending_capped_at_10001`,
        incentives: 'SELECT count(*)::int total,count(*) FILTER(WHERE queued_at IS NULL)::int unqueued,count(*) FILTER(WHERE queued_at IS NULL AND next_attempt_at<=now())::int due FROM public.veo_incentive_notices',
        dispatch: 'SELECT status,count(*)::int count,min(checked_at) oldest_check,max(checked_at) newest_check FROM public.veo_intake_dispatch GROUP BY status',
        sources: 'SELECT status,count(*)::int count,min(due_at) oldest_due FROM public.veo_source_jobs GROUP BY status',
        salary: 'SELECT count(*)::int queued,count(*) FILTER(WHERE work_date=public.veo_today()-1)::int yesterday FROM public.veo_salary_reconciliation'
    })) report.queues[label] = await read('queue-' + label, sql);
    report.databaseCrons = await read('database-crons', `SELECT jobid,jobname,schedule,active,
        CASE WHEN command ILIKE '%veo_storage_maintenance%' THEN 'storage_maintenance' WHEN command ILIKE '%http%' THEN 'http_request' ELSE 'other_sql' END command_kind
        FROM cron.job ORDER BY jobid LIMIT 40`);
    const wanted = ['veo_maintenance', 'veo_operations_maintenance', 'veo_automatic_intake_tick', 'veo_refresh_all_discipline', 'veo_claim_telegram_sync',
        'veo_intake_progress', 'veo_claim_events', 'veo_claim_background_job', 'veo_claim_maintenance_phase', 'veo_require_background_capacity',
        'veo_storage_status', 'veo_record_storage_metrics', 'veo_storage_maintenance', 'veo_refresh_worker_quota'];
    const definitions = await read('definitions', `SELECT proname,provolatile,proconfig,prosrc FROM pg_proc
        WHERE pronamespace='public'::regnamespace AND proname=ANY($1::text[])`, [wanted]);
    await writeJson(path.join(directory, 'functions.json'), definitions.rows);
    report.functions = definitions.rows.map(({ prosrc, ...row }) => ({ ...row, sourceHash: hash(prosrc) }));
    const extensions = await read('extensions', "SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_stat_statements'");
    const extension = extensions.rows[0]?.nspname;
    if (extension && !/^[a-z_][a-z0-9_]*$/.test(extension)) throw Error('Unexpected statistics schema');
    await sample(extension);
    if (seconds) {
        await new Promise(resolve => setTimeout(resolve, seconds * 500)); await sample(extension);
        await new Promise(resolve => setTimeout(resolve, seconds * 500)); await sample(extension);
    }
} catch (error) { report.errors.audit = error.code || error.name; process.exitCode = 1; }
finally {
    await db.end().catch(() => {}); report.finishedAt = new Date().toISOString();
    await writeJson(path.join(directory, 'audit.json'), report);
    await writeJson(path.join(ROOT, 'evidence/latest-minute-workload.json'), { directory, at: report.at, finishedAt: report.finishedAt, readOnly: true });
    console.log(JSON.stringify({ directory, samples: report.snapshots.length, readOnly: true, errors: report.errors }));
}
