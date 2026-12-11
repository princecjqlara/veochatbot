// Metadata-only salary queue optimization. Never invokes maintenance, dispatch,
// financial calculations or messaging; normal scheduled work owns processing.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { archiveCapacityAvailable } from './lib/event-archive-local.mjs';
import { assertProjectCredentials, digest } from './lib/database-migration-safety.mjs';

const mode = process.argv[2];
assert(['status', 'preflight', 'apply', 'verify'].includes(mode), 'Choose status, preflight, apply or verify');
const directory = '.vercel/salary-daily-seed';
fs.mkdirSync(directory, { recursive: true });
const file = 'supabase/migrations/202612030003_veo_salary_daily_seed.sql';
const original = fs.readFileSync(file, 'utf8');
const sql = original.replace(/\r\n?/g, '\n').replace(/^[ \t]*(?:BEGIN|COMMIT);[ \t]*$/gm, '');
const hash = digest(original);
const testFile = 'src/lib/__tests__/veo-salary-daily-seed-sql.test.ts';
const fingerprint = digest(JSON.stringify([file, testFile, 'scripts/release-salary-daily-seed.mjs'].map(name => [name, digest(fs.readFileSync(name))])));
const env = parseEnv(fs.readFileSync('.env.local', 'utf8'));
const target = assertProjectCredentials(env, 'mjuluaqrvbnycisnarzi');
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-salary-checkpoint-' + mode, connectionTimeoutMillis: 8000, query_timeout: 6000 });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project: target.project, sha256: hash, fingerprint,
    passed: false, businessRowsChanged: 0, maintenanceInvocations: 0, customerMessagesSent: 0 };

async function snapshot() {
    const functionRow = (await db.query(`SELECT oid,proowner,proacl,prosecdef,proconfig,provolatile,proparallel,prosrc,
        pg_get_functiondef(oid) definition FROM pg_proc WHERE oid='public.veo_maintenance()'::regprocedure`)).rows[0];
    assert(functionRow, 'Maintenance function unavailable');
    const { definition, prosrc, ...authority } = functionRow;
    const triggers = (await db.query(`SELECT t.oid,t.tgrelid,t.tgenabled,pg_get_triggerdef(t.oid) definition,
        digest(p.prosrc,'sha256')::text function_sha256 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
        WHERE NOT t.tgisinternal AND (p.prosrc ILIKE '%veo_salary_reconciliation%' OR p.prosrc ILIKE '%veo_queue_salary%')
        ORDER BY t.oid`)).rows;
    return { authority, definition, prosrc, triggers };
}
function summary(value) { return { authority: value.authority, functionSha256: digest(value.definition), triggers: value.triggers }; }
async function state() {
    const installed = (await db.query("SELECT to_regclass('app_private.veo_salary_seed_state') IS NOT NULL installed")).rows[0].installed;
    const queue = (await db.query(`SELECT work_date,count(*)::int rows FROM public.veo_salary_reconciliation GROUP BY work_date ORDER BY work_date`)).rows;
    const checkpoints = installed ? (await db.query(`SELECT work_date,count(*)::int rows FROM app_private.veo_salary_seed_state GROUP BY work_date ORDER BY work_date`)).rows : [];
    return { installed, queue, checkpoints };
}
function verifyChange(before, after) {
    assert.deepEqual(after.authority, before.authority, 'Function identity or authority changed');
    assert.deepEqual(after.triggers, before.triggers, 'Financial correction triggers changed');
    const old = 'INSERT INTO veo_salary_reconciliation(user_id,work_date) VALUES(a.user_id,veo_today()-1) ON CONFLICT DO NOTHING;';
    const replacement = /WITH seeded AS \(\s*INSERT INTO app_private\.veo_salary_seed_state\(user_id,work_date\) VALUES\(a\.user_id,veo_today\(\)-1\)\s*ON CONFLICT\(user_id\) DO UPDATE SET work_date=EXCLUDED\.work_date\s*WHERE app_private\.veo_salary_seed_state\.work_date<EXCLUDED\.work_date RETURNING user_id,work_date\s*\) INSERT INTO veo_salary_reconciliation\(user_id,work_date\) SELECT user_id,work_date FROM seeded ON CONFLICT DO NOTHING;/g;
    assert.equal([...after.prosrc.matchAll(replacement)].length, 1, 'Expected exact daily checkpoint replacement');
    assert(!after.prosrc.includes(old), 'Repeated daily seeding remains');
    if (before.prosrc !== after.prosrc) assert.equal(after.prosrc.replace(replacement, old), before.prosrc, 'Unrelated maintenance code changed');
}
async function verifyAccess() {
    const access = (await db.query(`SELECT has_table_privilege('anon','app_private.veo_salary_seed_state','SELECT,INSERT,UPDATE,DELETE') anonymous,
        has_table_privilege('authenticated','app_private.veo_salary_seed_state','SELECT,INSERT,UPDATE,DELETE') authenticated`)).rows[0];
    assert.deepEqual(access, { anonymous: false, authenticated: false });
    const foreignKeys = (await db.query(`SELECT confrelid::regclass::text parent,confdeltype FROM pg_constraint
        WHERE conrelid='app_private.veo_salary_seed_state'::regclass AND contype='f'`)).rows;
    assert.deepEqual(foreignKeys, [{ parent: 'veo_accounts', confdeltype: 'c' }]);
    return access;
}
let transaction = false;
try {
    await db.connect();
    await db.query("SET statement_timeout='3s';SET lock_timeout='250ms';SET work_mem='1MB';SET jit=off;SET max_parallel_workers_per_gather=0");
    report.before = summary(await snapshot());
    report.stateBefore = await state();
    if (mode !== 'status') {
        const health = (await db.query('SELECT public.veo_storage_status() health')).rows[0].health;
        report.health = { checkedAt: health.checked_at, fresh: health.metrics_fresh && health.resource_metrics_fresh, resourcePressure: health.resource_pressure };
        assert(archiveCapacityAvailable(health), 'DEFER: fresh resource headroom required');
        if (mode === 'apply') {
            const preflight = JSON.parse(fs.readFileSync(directory + '/preflight.json', 'utf8'));
            const tests = JSON.parse(fs.readFileSync(directory + '/tests.json', 'utf8'));
            assert(preflight.passed && preflight.rolledBack && preflight.fingerprint === fingerprint && Date.now() - Date.parse(preflight.at) < 3600000, 'A recent matching rollback preflight is required');
            assert.deepEqual(report.before, preflight.before, 'Maintenance or correction triggers changed since preflight');
            assert(tests.success && tests.numFailedTests === 0 && tests.numPassedTests >= 6, 'Daily checkpoint SQL tests must pass');
        }
        await db.query('BEGIN');transaction = true;
        assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'DEFER: schema maintenance busy');
        const before = await snapshot();
        // Compare while holding the installer lock as well as before admission.
        assert.deepEqual(summary(before), report.before, 'Concurrent function change detected');
        if (mode !== 'verify') {
            if (mode === 'preflight') fs.writeFileSync(directory + '/previous-maintenance.sql', before.definition, { mode: 0o600 });
            await db.query(sql);
        }
        verifyChange(before, await snapshot());
        report.permissions = await verifyAccess();
        const applied = (await db.query("SELECT version FROM app_private.schema_migrations WHERE version='202612030003'")).rows;
        assert.equal(applied.length, 1, 'Migration receipt absent');
        // The checkpoint starts empty: no financial rows are seeded by installation.
        if (!report.stateBefore.installed) assert.equal((await db.query('SELECT count(*)::int n FROM app_private.veo_salary_seed_state')).rows[0].n, 0);
        report.after = summary(await snapshot());
        await db.query(mode === 'apply' ? 'COMMIT' : 'ROLLBACK');transaction = false;
        report.applied = mode === 'apply';report.rolledBack = mode !== 'apply';
        if (mode === 'preflight') {
            assert.deepEqual(summary(await snapshot()), report.before, 'Preflight did not restore original function');
            assert.equal((await state()).installed, report.stateBefore.installed, 'Preflight left a checkpoint table');
        }
        report.stateAfter = await state();
    }
    report.passed = true;
} catch (error) {
    if (transaction) await db.query('ROLLBACK').catch(() => {});
    report.error = error.message;report.code = error.code;process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    report.finishedAt = new Date().toISOString();
    const destination = directory + '/' + mode + (report.passed ? '' : '-attempt') + '.json';
    fs.writeFileSync(destination, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify({ passed: report.passed, mode, applied: report.applied, rolledBack: report.rolledBack,
        before: report.stateBefore, after: report.stateAfter, error: report.error, code: report.code, receipt: destination }));
}
