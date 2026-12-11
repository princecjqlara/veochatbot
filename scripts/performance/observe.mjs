// Read-only prerequisite collection. Never invokes cron/delivery routes or applies migrations.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, digest } from '../lib/database-migration-safety.mjs';
import { loadConfig, ROOT as CRON_ROOT, repo, writeJson } from '../local-cron/config.mjs';
import { credential } from '../local-cron/credentials.mjs';
import { summarize } from './summary.mjs';

process.chdir(repo);
const mode = process.argv[2];
if (!['once', 'watch', 'report'].includes(mode) || process.argv.length > 3) throw Error('Use observe.mjs once|watch|report');
const directory = path.join(repo, '.vercel/performance-baseline');
await fs.mkdir(directory, { recursive: true });
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
async function report() {
    const files = (await fs.readdir(directory)).filter(f => /^sample-\d+\.json$/.test(f));
    const samples = await Promise.all(files.map(f => readJson(path.join(directory, f))));
    const result = summarize(samples);
    await writeJson(path.join(directory, 'summary.json'), result);
    return result;
}
async function sample(reconcile) {
    const result = { at: new Date().toISOString(), readOnly: true, jobEndpointsInvoked: 0, errors: {} };
    const env = parseEnv((await fs.readFile('.env.local', 'utf8')).replace(/^\uFEFF/, ''));
    const target = assertProjectCredentials(env, 'mjuluaqrvbnycisnarzi');
    result.project = target.project;
    const db = new pg.Client({ connectionString: env.DATABASE_POOLER_URL_6543 || target.connectionString,
        ssl: { rejectUnauthorized: false }, application_name: 'veo-baseline-read-only', connectionTimeoutMillis: 8000, query_timeout: 6000 });
    db.on('error', () => {});
    async function query(label, sql) {
        try {
            await db.query('BEGIN READ ONLY');
            await db.query("SET LOCAL statement_timeout='2s'; SET LOCAL lock_timeout='200ms'; SET LOCAL work_mem='1MB'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0");
            const response = await db.query(sql); await db.query('COMMIT'); return response.rows;
        } catch (e) { await db.query('ROLLBACK').catch(() => {}); result.errors[label] = e.code || e.name; return []; }
    }
    const start = performance.now();
    try {
        await db.connect();
        result.database = (await query('database', `SELECT stats_reset,xact_commit,xact_rollback,blks_read,blks_hit,temp_bytes,deadlocks
            FROM pg_stat_database WHERE datname=current_database()`))[0];
        const extension = (await query('extension', `SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_stat_statements'`))[0]?.nspname;
        if (extension && /^[a-z_][a-z0-9_]*$/.test(extension)) {
            result.statements = (await query('statements', `SELECT i.stats_reset,i.dealloc,s.* FROM "${extension}".pg_stat_statements_info i CROSS JOIN
                (SELECT sum(calls)::text calls,sum(total_exec_time)::text execution_ms,sum(shared_blks_hit)::text buffer_hits,
                sum(shared_blks_read)::text buffer_reads,sum(temp_blks_written)::text temp_blocks_written
                FROM "${extension}".pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())) s`))[0];
            result.topStatements = await query('top-statements', `SELECT queryid::text,calls,total_exec_time,shared_blks_hit,shared_blks_read,temp_blks_written
                FROM "${extension}".pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) ORDER BY total_exec_time DESC LIMIT 20`);
        }
        result.storage = (await query('storage', `SELECT pg_database_size(current_database())::text physical_database_bytes,
            sum(pg_relation_size(relid))::text table_bytes,sum(pg_indexes_size(relid))::text index_bytes,
            sum(pg_total_relation_size(relid)-pg_relation_size(relid)-pg_indexes_size(relid))::text toast_and_auxiliary_bytes
            FROM pg_stat_user_tables`))[0];
        result.activity = await query('activity', `SELECT state,wait_event_type,count(*)::int sessions FROM pg_stat_activity
            WHERE datname=current_database() AND pid<>pg_backend_pid() GROUP BY 1,2`);
        result.queues = {};
        for (const [name, sql] of Object.entries({
            events: `SELECT count(*)::int pending_capped_at_10001,min(received_at) oldest_in_sample FROM
                (SELECT received_at FROM public.veo_event_inbox WHERE status<>'done' LIMIT 10001) q`,
            dispatch: `SELECT count(*)::int pending_capped_at_10001,min(eligible_at) earliest_eligible_in_sample FROM
                (SELECT eligible_at FROM public.veo_intake_dispatch WHERE status IN('waiting','offered') LIMIT 10001) q`,
            sources: `SELECT count(*)::int pending_capped_at_10001,min(due_at) earliest_due_in_sample FROM
                (SELECT due_at FROM public.veo_source_jobs WHERE status IN('pending','failed','processing') LIMIT 10001) q`
        })) result.queues[name] = (await query('queue-' + name, sql))[0];
        if (reconcile) {
            result.migrations = await query('migrations', 'SELECT filename,sha256,project_ref,applied_at FROM app_private.veobot_project_migrations ORDER BY filename');
            result.databaseSchedules = await query('database-schedules', 'SELECT jobid,jobname,schedule,active FROM cron.job ORDER BY jobid');
            result.functions = await query('functions', `SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) arguments,md5(p.prosrc) source_hash
                FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN('public','app_private') AND p.proname LIKE 'veo_%' ORDER BY 1,2,3`);
            result.installedFeatures = (await query('installed-features', `SELECT
                to_regprocedure('public.veo_scheduler_work()') IS NOT NULL scheduler_probe,
                to_regprocedure('public.veo_scheduler_health_snapshot()') IS NOT NULL scheduler_health,
                to_regclass('app_private.veo_salary_seed_state') IS NOT NULL salary_checkpoint,
                (SELECT strpos(prosrc,'app_private.veo_salary_seed_state')>0 FROM pg_proc WHERE oid=to_regprocedure('public.veo_maintenance()')) salary_seed_patch`))[0];
        }
    } catch (e) { result.errors.connection = e.code || e.name; }
    finally { await db.end().catch(() => {}); }
    result.collectorDurationMs = Math.round(performance.now() - start);
    try {
        const status = await readJson(path.join(CRON_ROOT, 'status.json'));
        result.scheduler = { state: status.state, target: status.target, heartbeatAt: status.heartbeatAt, gate: status.gate };
    } catch (e) { result.errors.scheduler = e.code || e.name; }
    if (reconcile) {
        const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
        result.source = { head: git(['rev-parse', 'HEAD']), changes: git(['status', '--porcelain']).split('\n').filter(Boolean), migrationHashes: {} };
        result.migrationReconciliation = { matched: [], mismatched: [], unrecorded: [], caveat: 'Missing receipts do not prove a migration is absent; verify installed definitions and release receipts.' };
        const installed = new Map((result.migrations || []).map(row => [row.filename, row]));
        for (const name of (await fs.readdir('supabase/migrations')).filter(n => n.endsWith('.sql')).sort()) {
            const original = await fs.readFile(path.join('supabase/migrations', name), 'utf8');
            const normalized = original.replace(/\r\n?/g, '\n');
            result.source.migrationHashes[name] = digest(original);
            const receipt = installed.get(name);
            const key = !receipt ? 'unrecorded' : receipt.project_ref === target.project &&
                [original, normalized, normalized.replace(/\n/g, '\r\n')].some(value => digest(value) === receipt.sha256) ? 'matched' : 'mismatched';
            result.migrationReconciliation[key].push(name);
        }
        try {
            const c = await loadConfig(), token = await credential();
            result.schedulerConfiguration = { mode: c.mode, enabled: c.enabled, project: c.project, targetOrigin: c.targetOrigin };
            const url = new URL('https://api.vercel.com/v9/projects/' + encodeURIComponent(c.project.projectId));
            url.searchParams.set('teamId', c.project.orgId);
            const response = await fetch(url, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000), redirect: 'error' });
            if (!response.ok) throw Error('DeploymentVerificationUnavailable');
            const project = await response.json();
            if (project.id !== c.project.projectId || project.accountId !== c.project.orgId) throw Error('DeploymentIdentityMismatch');
            const production = project.targets?.production;
            result.deployment = { projectId: project.id, crons: project.crons && { definitions: project.crons.definitions, enabledAt: project.crons.enabledAt, disabledAt: project.crons.disabledAt },
                production: production && { id: production.id, url: production.url, createdAt: production.createdAt, readyState: production.readyState, gitCommitSha: production.meta?.githubCommitSha || production.meta?.gitCommitSha || null } };
        } catch (e) { result.errors.deployment = e.name; }
    }
    await writeJson(path.join(directory, 'sample-' + Date.parse(result.at) + '.json'), result);
    console.log(JSON.stringify({ at: result.at, errors: result.errors, collectorDurationMs: result.collectorDurationMs }));
}
if (mode === 'report') console.log(JSON.stringify(await report(), null, 2));
else {
    // Exclusive file creation makes overlapping collectors fail closed. A stale
    // lock after a crash requires operator inspection; never silently steal it.
    const lockPath = path.join(directory, 'collector.lock');
    const lock = await fs.open(lockPath, 'wx', 0o600);
    try {
        await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
        const end = Date.now() + 7 * 86400000;
        let count = 0;
        do {
            await sample(count % 96 === 0); await report(); count++;
            if (mode !== 'watch' || Date.now() >= end) break;
            await new Promise(resolve => setTimeout(resolve, 15 * 60000));
        } while (true);
    } finally { await lock.close(); await fs.unlink(lockPath); }
}
