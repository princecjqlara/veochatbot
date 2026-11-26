import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, schemaMigrationPlan, migrationFingerprintMatches, digest } from './lib/database-migration-safety.mjs';

const mode = process.argv[2];
assert(['preflight', 'apply', 'verify'].includes(mode), 'Choose preflight, apply or verify');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
const item = schemaMigrationPlan().find(m => m.name === '202611250001_veo_collection_health_read.sql');
assert(item);
const db = new pg.Client({ connectionString: env.DATABASE_POOLER_URL_6543 || target.connectionString,
    ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, query_timeout: 12000, application_name: 'veo-collection-health-read' });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project, migration: item.name, sha256: item.sha256,
    business_records_modified: 0, indexes_created: 0, schema_reload_requested: false, checks: [] };
const properties = async () => (await db.query(`SELECT oid,proowner,proacl,provolatile,prosecdef,proconfig,pg_get_function_arguments(oid) arguments
    FROM pg_proc WHERE oid='veo_collection_status(uuid)'::regprocedure`)).rows[0];
try {
    await db.connect();
    await db.query(mode === 'verify' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ');
    await db.query("SET LOCAL statement_timeout='8s';SET LOCAL lock_timeout='1s';SET LOCAL jit=off");
    const before = await properties();
    const installed = (await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations WHERE filename=$1', [item.name])).rows[0];
    if (installed) assert(migrationFingerprintMatches(installed, item, project), 'Installed migration differs');
    if (!installed) {
        assert.notEqual(mode, 'verify', 'Migration is not installed');
        if (mode === 'apply') {
            const preflight = JSON.parse(fs.readFileSync('.vercel/collection-health-read-preflight.json', 'utf8'));
            assert(preflight.passed && preflight.project === project && preflight.sha256 === item.sha256 && Date.now() - Date.parse(preflight.at) < 3600000, 'A matching successful preflight is required');
        }
        assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'Another schema change is active');
        await db.query(item.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)', [item.name, item.sha256, project]);
    }
    assert.deepEqual(await properties(), before, 'Function authority, identity or settings changed');
    const actors = (await db.query("SELECT DISTINCT ON(role) user_id,role FROM veo_accounts WHERE active AND departed_at IS NULL ORDER BY role,user_id")).rows;
    const scopes = [];
    for (const actor of actors) {
        const scope = (await db.query('SELECT veo_scope($1) value', [actor.user_id])).rows[0].value;
        if (scope?.launch_at) scopes.push({ ...actor, scope });
    }
    assert(scopes.some(a => a.role === 'owner'), 'No active representative owner');
    const pageIds = [...new Set(scopes.flatMap(a => a.scope.page_ids))];
    // Independent grouped counts are shared across actor checks; never invoke
    // the original repeated full-history scan against the production inbox.
    const totals = (await db.query(`SELECT page_id,max(received_at) last_event_at,max(received_at) FILTER(WHERE status='done') last_processed_at,
        count(*) FILTER(WHERE status<>'done')::int pending,count(*) FILTER(WHERE status<>'done' AND last_error IS NOT NULL)::int errors,
        min(received_at) FILTER(WHERE status<>'done') oldest_pending_at FROM veo_event_inbox WHERE page_id=ANY($1::uuid[]) GROUP BY page_id`, [pageIds])).rows;
    const checkpoints = (await db.query('SELECT page_id,last_checked_at,last_error FROM veo_contact_identity_sync WHERE page_id=ANY($1::uuid[])', [pageIds])).rows;
    const existing = (await db.query('SELECT id FROM pages WHERE id=ANY($1::uuid[])', [pageIds])).rows.map(p => p.id);
    for (const actor of scopes) {
        const start = Date.now(), rows = (await db.query('SELECT veo_collection_status($1) value', [actor.user_id])).rows[0].value;
        assert.deepEqual(rows.map(r => r.page_id).sort(), actor.scope.page_ids.filter(p => existing.includes(p)).sort(), 'Scope membership changed');
        for (const row of rows) {
            const total = totals.find(t => t.page_id === row.page_id), sync = checkpoints.find(t => t.page_id === row.page_id);
            assert.equal(row.pending, total?.pending || 0);assert.equal(row.errors, total?.errors || 0);
            for (const key of ['last_event_at', 'last_processed_at', 'oldest_pending_at']) assert.equal(row[key] == null ? null : Date.parse(row[key]), total?.[key] == null ? null : +total[key]);
            assert.equal(row.identity_sync_at == null ? null : Date.parse(row.identity_sync_at), sync?.last_checked_at == null ? null : +sync.last_checked_at);
            assert.equal(row.identity_sync_error, sync?.last_error || null);
        }
        report.checks.push({ role: actor.role, actor_hash: digest(actor.user_id), pages: rows.length, pending: rows.reduce((n, r) => n + r.pending, 0), ms: Date.now() - start });
    }
    report.authority_preserved = true;
    await db.query(mode === 'apply' ? 'COMMIT' : 'ROLLBACK');
    report.passed = true;
} catch (error) {
    await db.query('ROLLBACK').catch(() => {});report.passed = false;report.error = error.message;report.code = error.code;process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    fs.writeFileSync('.vercel/collection-health-read-' + mode + '.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
