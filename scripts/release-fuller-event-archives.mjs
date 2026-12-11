import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, digest } from './lib/database-migration-safety.mjs';
import { archiveCapacityAvailable } from './lib/event-archive-local.mjs';

const mode = process.argv[2]; assert(['preflight', 'apply', 'verify'].includes(mode), 'Choose preflight, apply or verify');
const directory = '.vercel/storage-options-20261202', file = 'supabase/migrations/202612020005_veo_fuller_event_archives.sql';
const source = fs.readFileSync(file, 'utf8'), sha = digest(source);
const sql = source.replace(/\r\n?/g, '\n').replace(/^\s*(BEGIN|COMMIT);\s*$/gm, '');
const needle = sql.match(/needle:=\$old\$([\s\S]*?)\$old\$;/)[1], replacement = sql.match(/replacement:=\$new\$([\s\S]*?)\$new\$;/)[1];
const original = fs.readFileSync('supabase/migrations/202612020002_veo_completed_event_archives.sql', 'utf8').replace(/\r\n/g, '\n')
    .match(/CREATE FUNCTION public\.veo_event_archive_next\(p_token uuid\) RETURNS jsonb[\s\S]*?AS \$\$([\s\S]*?)\$\$;/)[1];
const expected = original.replace(needle, replacement);
const local = JSON.parse(fs.readFileSync(directory + '/fuller-archives-local.json', 'utf8'));
assert(local.passed && local.migration_sha256 === sha, 'Matching local archive selection tests required');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-fuller-archive-release', connectionTimeoutMillis: 8000, query_timeout: 5000 });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project, migration_sha256: sha,
    business_rows_changed: 0, production_files_changed: 0, query_canaries: [] };
async function snapshot() {
    return (await db.query(`SELECT prosrc,proowner,proacl::text,prosecdef,proconfig,provolatile,proparallel FROM pg_proc
        WHERE oid='public.veo_event_archive_next(uuid)'::regprocedure`)).rows[0];
}
async function capacity() {
    const h = (await db.query('SELECT veo_storage_status() h')).rows[0].h; report.health = h;
    assert(archiveCapacityAvailable(h), 'DEFER: existing source-read capacity checks require headroom');
}
function verified(before, after) {
    assert.equal(after.prosrc, expected, 'Archive eligibility or selection differs from tested source');
    const { prosrc: ignoredA, ...a } = before, { prosrc: ignoredB, ...b } = after;
    assert.deepEqual(a, b, 'Archive permissions or execution settings changed');
}
function nodes(plan) { return [plan, ...(plan.Plans || []).flatMap(nodes)]; }
async function canaries() {
    const windows = [0, Number((await db.query("SELECT heap_block FROM app_private.veo_event_archive_control WHERE singleton")).rows[0].heap_block)];
    for (const start of new Set(windows)) {
        await capacity();
        const results = [];
        for (const [label, text] of [['before', needle], ['after', replacement]]) {
            const query = text.replace(' INTO items', '').replace(/c\.heap_block/g, '$1::bigint').replace(/\bblock_end\b/g, '$2::bigint').trim().replace(/;$/, '');
            const parameters = [start, start + 64];
            await db.query('BEGIN READ ONLY');
            try {
                const plan = (await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + query, parameters)).rows[0]['QUERY PLAN'][0];
                const scans = nodes(plan.Plan), eventScans = scans.filter(n => n['Relation Name'] === 'veo_event_inbox');
                assert(eventScans.length > 0 && eventScans.every(n => ['Tid Range Scan', 'Tid Scan'].includes(n['Node Type'])), 'Unbounded event-table plan rejected');
                assert(!scans.some(n => n['Temp Read Blocks'] > 0 || n['Temp Written Blocks'] > 0 || n['Sort Space Type'] === 'Disk'
                    || n['Hash Batches'] > 1), 'Sample query spilled to disk');
                assert(plan['Execution Time'] < 750, 'Sample execution exceeded its query budget');
                const rows = (await db.query(query, parameters)).rows[0].jsonb_agg || [];
                const groups = new Map();
                for (const row of rows) {
                    const key = JSON.parse(row.record_text).page_id;
                    groups.set(key, (groups.get(key) || 0) + 1);
                }
                const firstPage = rows.length ? JSON.parse(rows[0].record_text).page_id : null;
                assert(rows.length <= 250 && (label === 'before' || groups.size <= 1), 'Archive selection exceeded its scope');
                results.push({ label, selected_rows: rows.length, first_file_rows: groups.get(firstPage) || 0,
                    execution_ms: plan['Execution Time'], temporary_blocks: 0, source_scan_types: eventScans.map(n => n['Node Type']) });
                await db.query('COMMIT');
            } catch (error) { await db.query('ROLLBACK'); throw error; }
        }
        report.query_canaries.push({ start_heap_block: start, results });
    }
}
try {
    await db.connect(); await db.query("SET statement_timeout='2s';SET lock_timeout='500ms';SET work_mem='1MB';SET jit=off;SET max_parallel_workers_per_gather=0;SET timezone='UTC';SET datestyle='ISO,YMD'");
    report.before = await snapshot();
    assert([original, expected].includes(report.before.prosrc), 'Current archive selection differs; preserve it for review');
    if (mode === 'preflight') {
        await capacity(); await canaries();
        await db.query('BEGIN');
        try { await db.query(sql); verified(report.before, await snapshot()); } finally { await db.query('ROLLBACK'); }
        assert.deepEqual(await snapshot(), report.before, 'Preflight changed archive selection'); report.rolled_back = true;
    } else if (mode === 'apply') {
        const preflight = JSON.parse(fs.readFileSync(directory + '/fuller-archives-preflight.json', 'utf8'));
        assert(preflight.passed && preflight.rolled_back && preflight.migration_sha256 === sha
            && Date.now() - Date.parse(preflight.at) < 3600000, 'Recent matching measured preflight required');
        assert.equal(Number(fs.readFileSync(directory + '/regression-exit-code.txt', 'utf8').trim()), 0, 'Successful deployment regression gate required');
        await capacity(); await db.query('BEGIN');
        try {
            assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'DEFER: schema maintenance busy');
            assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0)) held")).rows[0].held, 'DEFER: maintenance capacity busy');
            await db.query(sql); verified(report.before, await snapshot());
            await db.query(`INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)
                ON CONFLICT(filename) DO NOTHING`, [file.split('/').at(-1), sha, project]);
            await db.query('COMMIT'); report.applied = true;
        } catch (error) { await db.query('ROLLBACK'); throw error; }
    } else {
        const applied = JSON.parse(fs.readFileSync(directory + '/fuller-archives-apply.json', 'utf8'));
        assert(applied.passed && applied.applied && applied.migration_sha256 === sha, 'Successful application receipt required');
        verified(applied.before, await snapshot()); await canaries();
    }
    report.after = await snapshot(); report.passed = true;
} catch (error) {
    report.passed = false; report.deferred = error.message.startsWith('DEFER:'); report.error = error.message; report.code = error.code; process.exitCode = 1;
} finally {
    await db.end().catch(() => {}); report.finished_at = new Date().toISOString();
    const destination = directory + '/fuller-archives-' + mode + (report.passed ? '' : '-attempt') + '.json';
    fs.writeFileSync(destination, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ mode, passed: report.passed, applied: report.applied, deferred: report.deferred,
        canaries: report.query_canaries, error: report.error, code: report.code, receipt: destination }));
}
