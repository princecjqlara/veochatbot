import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, schemaMigrationPlan, migrationFingerprintMatches, digest } from './lib/database-migration-safety.mjs';

const mode = process.argv[2];
assert(['preflight', 'apply', 'verify'].includes(mode), 'Choose preflight, apply or verify');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
const item = schemaMigrationPlan().find(m => m.name === '202611240001_veo_access_read_efficiency.sql');
assert(item);
const db = new pg.Client({ connectionString: env.DATABASE_POOLER_URL_6543 || target.connectionString,
    ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, query_timeout: 12000, application_name: 'veo-access-read-efficiency' });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project, migration: item.name, sha256: item.sha256, business_records_modified: 0, schema_reload_requested: false };
const signatures = ['veo_access_context(uuid)', 'veo_scope(uuid)', 'veo_member_suspension(uuid)'];
async function properties() {
    return (await db.query(`SELECT oid::regprocedure::text signature,oid,proowner,proacl,provolatile,prosecdef,proconfig,prosrc,pg_get_function_arguments(oid) arguments FROM pg_proc WHERE oid=ANY($1::regprocedure[]) ORDER BY oid`, [signatures])).rows;
}
async function snapshots(actors) {
    const rows = [];
    for (const actor of actors) {
        const started = Date.now(), data = (await db.query('SELECT veo_access_context($1) value', [actor.user_id])).rows[0].value;
        rows.push({ role: actor.role, actor_hash: digest(actor.user_id), value_hash: digest(JSON.stringify(data)), ms: Date.now() - started });
    }
    return rows;
}
try {
    await db.connect();
    await db.query(mode === 'verify' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ');
    await db.query("SET LOCAL statement_timeout='8s';SET LOCAL lock_timeout='1s';SET LOCAL jit=off");
    const before = await properties();assert.equal(before.length, 3);
    const installed = (await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations WHERE filename=$1', [item.name])).rows[0];
    if (installed) assert(migrationFingerprintMatches(installed, item, project), 'Installed migration differs');
    const actors = (await db.query("SELECT DISTINCT ON(role) user_id,role FROM veo_accounts WHERE active AND departed_at IS NULL ORDER BY role,user_id")).rows;
    report.before = await snapshots(actors);
    if (!installed) {
        assert.notEqual(mode, 'verify', 'Migration is not installed');
        if (mode === 'apply') {
            const preflight = JSON.parse(fs.readFileSync('.vercel/access-read-efficiency-preflight.json', 'utf8'));
            assert(preflight.passed && preflight.project === project && preflight.sha256 === item.sha256 && Date.now() - Date.parse(preflight.at) < 3600000, 'A matching successful preflight is required');
        }
        assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'Another schema change is active');
        await db.query(item.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)', [item.name, item.sha256, project]);
    }
    const after = await properties();
    for (let i = 0; i < before.length; i++) {
        for (const key of ['signature', 'oid', 'proowner', 'proacl', 'provolatile', 'prosecdef', 'proconfig', 'arguments']) assert.deepEqual(after[i][key], before[i][key], 'Function authority or settings changed');
        if (!before[i].signature.startsWith('veo_access_context(')) assert.equal(after[i].prosrc, before[i].prosrc, 'Canonical permission behavior changed');
    }
    assert(after.find(f => f.signature.startsWith('veo_access_context(')).prosrc.includes('scoped:=veo_scope(p_actor);'), 'Optimized body is missing');
    report.after = await snapshots(actors);
    assert.deepEqual(report.after.map(({ ms, ...r }) => r), report.before.map(({ ms, ...r }) => r), 'Representative access results changed');
    report.authority_preserved = true;
    await db.query(mode === 'apply' ? 'COMMIT' : 'ROLLBACK');
    report.passed = true;
} catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    report.passed = false;report.error = error.message;report.code = error.code;process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    fs.writeFileSync('.vercel/access-read-efficiency-' + mode + '.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
