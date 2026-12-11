// Database-only compatible release. All archive bytes use the existing codec
// and owner reader; no customer event is dispatched by these probes.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, digest } from './lib/database-migration-safety.mjs';
import { archiveCapacityAvailable } from './lib/event-archive-local.mjs';

const mode = process.argv[2];
assert(['preflight', 'apply', 'verify'].includes(mode), 'Choose preflight, apply or verify');
const directory = '.vercel/lossless-event-retention';fs.mkdirSync(directory, { recursive: true });
const file = 'supabase/migrations/202612030002_veo_lossless_event_retention.sql';
const source = fs.readFileSync(file, 'utf8'), sha256 = digest(source);
const sql = source.replace(/\r\n?/g, '\n').replace(/^\s*(BEGIN|COMMIT);\s*$/gm, '');
const files = ['supabase/migrations/202612020002_veo_completed_event_archives.sql',
    'src/lib/veo-event-archive-codec.mjs', 'src/lib/veo-event-archive-worker.mjs',
    'src/app/api/cron/event-archives/route.ts', 'src/app/api/workspace/event-archives/route.ts',
    'src/lib/__tests__/veo-event-archives-sql.test.ts', 'scripts/release-event-archives.mjs', file,
    'scripts/release-lossless-event-retention.mjs', 'src/lib/veo-laptop-archive-client.mjs',
    'scripts/lib/laptop-event-archive-store.mjs', 'scripts/lib/laptop-event-archive-server.mjs',
    'scripts/laptop-event-archives.mjs', 'scripts/laptop-event-archives.test.mjs', 'scripts/test-receipt-cleanup.mjs'];
const fingerprint = digest(JSON.stringify(files.map(name => [name, digest(fs.readFileSync(name))])));
const validation = JSON.parse(fs.readFileSync('.vercel/event-archive-release/validate-local.json', 'utf8'));
assert(validation.passed && validation.fingerprint === fingerprint && validation.checks.every(check => check.exit_code === 0),
    'Matching successful archive, regression, TypeScript and build checks required');
const project = 'mjuluaqrvbnycisnarzi';
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), target = assertProjectCredentials(env, project);
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 8000, query_timeout: 8000, application_name: 'veo-lossless-retention-' + mode });
db.on('error', () => {});
const signatures = ['public.veo_storage_maintenance()', 'public.veo_event_archive_next(uuid)',
    'public.veo_event_archive_prepare(uuid,uuid,uuid,text[],integer,text)',
    'public.veo_event_archive_commit(uuid,uuid,text[],text,text)'];
const report = { at: new Date().toISOString(), mode, project, migration_sha256: sha256, fingerprint,
    customer_messages_sent: 0, synthetic_events_committed: 0, source_rows_changed: 0, canaries: [] };
async function snapshot() {
    const result = [];
    for (const signature of signatures) result.push({ signature, ...(await db.query(`SELECT prosrc,proowner,proacl::text,prosecdef,proconfig,
        provolatile,proparallel,pg_get_functiondef(oid) definition FROM pg_proc WHERE oid=$1::regprocedure`, [signature])).rows[0] });
    return result;
}
const summary = rows => rows.map(({ signature, definition, prosrc, ...attributes }) => ({ signature, sha256: digest(definition), ...attributes }));
async function capacity() {
    const health = (await db.query('SELECT public.veo_storage_status() health')).rows[0].health;
    assert(archiveCapacityAvailable(health), 'DEFER: existing archive resource gates require fresh headroom');
    report.resource_pressure = health.resource_pressure;
}
function verify(before, after) {
    for (let i = 0; i < after.length; i++) {
        assert(after[i].prosrc.includes('veo_lossless_event_retention_v1'), 'Lossless preservation patch missing');
        const attributes = row => { const { definition, prosrc, ...rest } = row;return rest; };
        assert.deepEqual(attributes(after[i]), attributes(before[i]), 'Function privileges or execution settings changed');
    }
    assert(!after[0].prosrc.includes("SET payload='{}'"), 'Destructive payload clearing remains enabled');
    assert(after[0].prosrc.includes('maintenance_at=clock_timestamp()'), 'Maintenance monitoring must remain active');
    assert(after[3].prosrc.includes('row_to_json(r)::text<>line') && after[3].prosrc.includes('Verified archive backup unavailable'),
        'Exact source and second-copy verification must remain mandatory');
}
function nodes(plan) { return [plan, ...(plan.Plans || []).flatMap(nodes)]; }
async function canaries(after) {
    const block = Number((await db.query('SELECT heap_block FROM app_private.veo_event_archive_control WHERE singleton')).rows[0].heap_block);
    const selection = after[1].prosrc.match(/WITH candidates AS MATERIALIZED\([\s\S]*?\)s;/)?.[0];
    assert(selection, 'Expected bounded archive selection required');
    const query = selection.replace(' INTO items', '').replace(/c\.heap_block/g, '$1::bigint').replace(/\bblock_end\b/g, '$2::bigint').replace(/;$/, '');
    for (const start of new Set([0, block])) {
        const params = [start, start + 64];
        const plan = (await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + query, params)).rows[0]['QUERY PLAN'][0];
        const scans = nodes(plan.Plan), sourceScans = scans.filter(n => n['Relation Name'] === 'veo_event_inbox');
        assert(sourceScans.length && sourceScans.every(n => ['Tid Range Scan', 'Tid Scan'].includes(n['Node Type'])), 'Unbounded source scan rejected');
        assert(plan['Execution Time'] < 750 && !scans.some(n => n['Temp Read Blocks'] > 0 || n['Temp Written Blocks'] > 0
            || n['Sort Space Type'] === 'Disk' || n['Hash Batches'] > 1), 'Bounded read exceeded its resource budget');
        const rows = (await db.query(query, params)).rows[0].jsonb_agg || [];
        assert(rows.length <= 250 && new Set(rows.map(r => JSON.parse(r.record_text).page_id)).size <= 1);
        report.canaries.push({ start_block: start, rows: rows.length, rows_with_payload: rows.filter(r => Object.keys(JSON.parse(r.record_text).payload).length > 0).length,
            execution_ms: plan['Execution Time'], source_scan_types: sourceScans.map(n => n['Node Type']), temporary_blocks: 0 });
    }
}
try {
    await db.connect();
    await db.query("SET statement_timeout='5s';SET lock_timeout='500ms';SET work_mem='1MB';SET jit=off;SET max_parallel_workers_per_gather=0;SET timezone='UTC';SET datestyle='ISO,YMD'");
    await capacity();
    const before = await snapshot();report.before = summary(before);
    const installed = (await db.query('SELECT sha256 FROM app_private.veobot_project_migrations WHERE filename=$1', [file.split('/').at(-1)])).rows[0];
    if (installed) assert.equal(installed.sha256, sha256, 'Installed migration differs');
    if (mode === 'apply') {
        const preflight = JSON.parse(fs.readFileSync(directory + '/preflight.json', 'utf8'));
        assert(preflight.passed && preflight.fingerprint === fingerprint && preflight.rolled_back
            && Date.now() - Date.parse(preflight.at) < 3600000, 'Recent matching rollback preflight required');
        assert.deepEqual(report.before, preflight.before, 'Functions changed after preflight');
    }
    if (mode === 'verify') assert(installed, 'Lossless retention is not installed');
    await db.query('BEGIN');
    try {
        assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'DEFER: schema maintenance busy');
        if (mode !== 'verify' && !installed) {
            if (mode === 'preflight') fs.writeFileSync(directory + '/original-functions.sql', before.map(r => r.definition).join('\n'));
            await db.query(sql);
        }
        const after = await snapshot();verify(before, after);await canaries(after);report.after = summary(after);
        if (mode === 'apply' && !installed) {
            await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)', [file.split('/').at(-1), sha256, project]);
            await db.query('COMMIT');report.applied = true;
        } else { await db.query('ROLLBACK');report.rolled_back = true; }
    } catch (error) { await db.query('ROLLBACK');throw error; }
    if (mode === 'preflight') assert.deepEqual(summary(await snapshot()), report.before, 'Preflight changed production functions');
    report.passed = true;
} catch (error) { report.passed = false;report.error = error.message;report.code = error.code;process.exitCode = 1; }
finally {
    await db.end().catch(() => {});report.finished_at = new Date().toISOString();
    const destination = directory + '/' + mode + (report.passed ? '' : '-attempt') + '.json';
    fs.writeFileSync(destination, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: report.passed, mode, applied: report.applied, rolled_back: report.rolled_back,
        error: report.error, code: report.code, canaries: report.canaries, receipt: destination }));
}
