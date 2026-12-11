import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, digest } from './lib/database-migration-safety.mjs';
import { archiveCapacityAvailable } from './lib/event-archive-local.mjs';

const mode = process.argv[2]; assert(['preflight', 'apply', 'verify'].includes(mode), 'Choose preflight, apply or verify');
const directory = '.vercel/storage-options-20261202', file = 'supabase/migrations/202612020004_veo_archive_lock_admission.sql';
const source = fs.readFileSync(file, 'utf8'), sha = digest(source);
const sql = source.replace(/\r\n?/g, '\n').replace(/^\s*(BEGIN|COMMIT);\s*$/gm, '');
const needle = sql.match(/needle:=\$old\$([\s\S]*?)\$old\$;/)[1], replacement = sql.match(/replacement:=\$new\$([\s\S]*?)\$new\$;/)[1];
const original = fs.readFileSync('supabase/migrations/202612020002_veo_completed_event_archives.sql', 'utf8').replace(/\r\n/g, '\n')
    .match(/CREATE FUNCTION app_private\.veo_archive_capacity\(\) RETURNS void[\s\S]*?AS \$\$([\s\S]*?)\$\$;/)[1];
const expected = original.replace('DECLARE h jsonb;BEGIN', 'DECLARE h jsonb;previous_timeout text;BEGIN').replace(needle, replacement);
const local = JSON.parse(fs.readFileSync(directory + '/archive-lock-local.json', 'utf8'));
assert(local.passed && local.local_server_stopped && local.migration_sha256 === sha, 'Matching PostgreSQL 17 contention tests required');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-archive-admission-release', connectionTimeoutMillis: 8000, query_timeout: 8000 });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project, migration_sha256: sha, business_rows_changed: 0, table_rewrites: 0 };
async function snapshot() {
    return (await db.query(`SELECT prosrc,proowner,proacl::text,prosecdef,proconfig,provolatile,proparallel FROM pg_proc
        WHERE oid='app_private.veo_archive_capacity()'::regprocedure`)).rows[0];
}
async function capacity() {
    const h = (await db.query('SELECT veo_storage_status() h')).rows[0].h; report.health = h;
    assert(archiveCapacityAvailable(h), 'DEFER: unchanged database resource gates require headroom');
}
function verified(before, after) {
    assert.equal(after.prosrc, expected, 'Archive resource checks differ from the exact tested implementation');
    const { prosrc: ignoredA, ...a } = before, { prosrc: ignoredB, ...b } = after;
    assert.deepEqual(a, b, 'Archive ownership, permissions or execution settings changed');
}
try {
    await db.connect(); await db.query("SET statement_timeout='5s';SET lock_timeout='500ms';SET work_mem='1MB';SET jit=off");
    report.before = await snapshot();
    assert([original, expected].includes(report.before.prosrc), 'Current archive capacity implementation differs; preserve it for review');
    if (mode === 'preflight') {
        await capacity(); await db.query('BEGIN');
        try { await db.query(sql); verified(report.before, await snapshot()); } finally { await db.query('ROLLBACK'); }
        assert.deepEqual(await snapshot(), report.before, 'Preflight changed the source'); report.rolled_back = true;
    } else if (mode === 'apply') {
        const preflight = JSON.parse(fs.readFileSync(directory + '/archive-admission-preflight.json', 'utf8'));
        assert(preflight.passed && preflight.rolled_back && preflight.migration_sha256 === sha
            && Date.now() - Date.parse(preflight.at) < 3600000, 'Recent matching preflight required');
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
        const applied = JSON.parse(fs.readFileSync(directory + '/archive-admission-apply.json', 'utf8'));
        assert(applied.passed && applied.applied && applied.migration_sha256 === sha, 'Successful application receipt required');
        verified(applied.before, await snapshot());
    }
    report.after = await snapshot(); report.passed = true;
} catch (error) {
    report.passed = false; report.deferred = error.message.startsWith('DEFER:'); report.error = error.message; report.code = error.code; process.exitCode = 1;
} finally {
    await db.end().catch(() => {}); report.finished_at = new Date().toISOString();
    // Function definitions are private receipts, not console output.
    const destination = directory + '/archive-admission-' + mode + (report.passed ? '' : '-attempt') + '.json';
    fs.writeFileSync(destination, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ mode, passed: report.passed, applied: report.applied, rolled_back: report.rolled_back,
        deferred: report.deferred, error: report.error, code: report.code, receipt: destination }));
}
