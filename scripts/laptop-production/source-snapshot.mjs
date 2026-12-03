import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { ROOT, repo, loadConfig, writeJson } from './config.mjs';
import { assertProjectCredentials } from '../lib/database-migration-safety.mjs';

const c = await loadConfig();
if (c.phase !== 'preparation' || !c.destinationLaptop) throw Error('An identified destination in preparation is required');
const env = parseEnv((await fs.readFile(path.join(repo, '.env.local'), 'utf8')).replace(/^\uFEFF/, ''));
const source = assertProjectCredentials(env, 'mjuluaqrvbnycisnarzi');
const directory = path.join(ROOT, 'snapshots', 'source-' + new Date().toISOString().replace(/\D/g, ''));
await fs.mkdir(directory, { recursive: true });
const report = { at: new Date().toISOString(), project: source.project, dataCaptureReadOnly: true, sourceBusinessWrites: 0, sourceMonitorRequests: 0, directory };
const db = new pg.Client({ connectionString: source.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-production-migration-inventory-read-only', connectionTimeoutMillis: 8000,
    statement_timeout: 8000, query_timeout: 10000, options: '-c default_transaction_read_only=on' });
db.on('error', () => {});
try {
    await db.connect();
    let health = (await db.query('SELECT public.veo_storage_status() value')).rows[0].value;
    if (!health.metrics_fresh || !health.resource_metrics_fresh) {
        // The existing monitor records real provider measurements; no customer records are changed.
        const response = await fetch(c.publicOrigin + '/api/cron/database-health', { headers: { authorization: 'Bearer ' + env.CRON_SECRET },
            redirect: 'error', signal: AbortSignal.timeout(35000) });
        await response.body?.cancel();
        health = (await db.query('SELECT public.veo_storage_status() value')).rows[0].value;
        report.monitorRefreshed = true;
        report.sourceMonitorRequests = 1;
    }
    if (!health.metrics_fresh || !health.resource_metrics_fresh || health.resource_pressure !== false
        || health.resources?.memory_available_bytes < 96 * 1048576 || health.resources?.load_1m > health.resources?.cpu_count
        || health.disk_available_bytes < 544 * 1048576) throw Error('Source capacity check deferred the fresh snapshot');
    report.health = health;
    report.version = (await db.query("SELECT current_setting('server_version') version,current_setting('server_version_num')::int number,pg_database_size(current_database())::text bytes")).rows[0];
    if (Math.floor(report.version.number / 10000) !== 17) throw Error('The source PostgreSQL major version changed');
    report.extensions = (await db.query('SELECT e.extname,e.extversion,n.nspname schema FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace ORDER BY e.extname')).rows;
    report.tables = (await db.query("SELECT n.nspname schema,c.relname name,c.relkind,c.reltuples::bigint estimated_rows,pg_total_relation_size(c.oid)::text bytes FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('public','app_private','extensions','auth','storage') AND c.relkind IN('r','p','m') ORDER BY 1,2")).rows;
    report.oidColumns = (await db.query("SELECT table_schema,table_name,column_name FROM information_schema.columns WHERE table_schema IN('public','app_private','storage','auth') AND udt_name IN('oid','regclass','regproc','regprocedure','regtype') ORDER BY 1,2,3")).rows;
    report.databaseJobs = (await db.query('SELECT jobid,schedule,command,active FROM cron.job ORDER BY jobid')).rows;
    report.buckets = (await db.query('SELECT id,name,public,file_size_limit,allowed_mime_types FROM storage.buckets ORDER BY id')).rows;
    report.archive = (await db.query("SELECT to_regclass('app_private.veo_event_archive_control')::text control,to_regclass('app_private.veo_calendar_compact_control')::text calendar_control")).rows[0];
    await writeJson(path.join(directory, 'inventory.json'), report);
} finally { await db.end().catch(() => {}); }

const binary = path.join(ROOT, 'tools/pgsql/bin'), url = new URL(source.connectionString);
const childEnv = { ...process.env, PATH: binary + ';' + process.env.PATH,
    PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: url.pathname.slice(1), PGSSLMODE: 'require', PGCONNECT_TIMEOUT: '8', PGTZ: 'UTC',
    PGAPPNAME: 'veo-production-snapshot-read-only',
    PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=120000 -c lock_timeout=1000 -c work_mem=2MB -c max_parallel_workers_per_gather=0' };
async function run(exe, args, log) {
    const output = await fs.open(log, 'wx', 0o600);
    try {
        await new Promise((resolve, reject) => {
            const child = spawn(path.join(binary, exe + '.exe'), args, { windowsHide: true, env: childEnv, stdio: ['ignore', output.fd, output.fd] });
            child.on('error', error => reject(Error('Snapshot tool could not start: ' + error.code)));
            child.on('exit', code => code === 0 ? resolve() : reject(Error('Snapshot tool failed; inspect its private log: ' + log)));
        });
    } finally { await output.close(); }
}
try {
    const file = path.join(directory, 'source.dump');
    console.log(JSON.stringify({ stage: 'capturing-consistent-source', directory, tables: report.tables.length }));
    await run('pg_dump', ['--format=custom', '--compress=3', '--no-owner', '--no-privileges', '--no-publications', '--no-subscriptions',
        ...['public', 'app_private', 'extensions', 'auth', 'storage'].flatMap(schema => ['--schema', schema]), '--file', file], path.join(directory, 'capture.log'));
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    report.dump = { file, bytes: (await fs.stat(file)).size, sha256: digest.digest('hex'), consistentSnapshot: true };
    await run('pg_restore', ['--list', file], path.join(directory, 'contents.list'));
    await run('pg_restore', ['--schema-only', '--no-owner', '--no-privileges', '--file', path.join(directory, 'source-schema.sql'), file], path.join(directory, 'schema-extract.log'));
    report.passed = true;
    await writeJson(path.join(ROOT, 'source-snapshot.json'), { manifest: path.join(directory, 'manifest.json'), dump: report.dump });
} catch (error) { report.passed = false; report.error = error.message; process.exitCode = 1; }
report.finishedAt = new Date().toISOString();
await writeJson(path.join(directory, 'manifest.json'), report);
console.log(JSON.stringify({ passed: report.passed, directory, dump: report.dump, error: report.error,
    sourceBusinessWrites: 0, sourceMonitorRequests: report.sourceMonitorRequests }));
