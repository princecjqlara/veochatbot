import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, schemaMigrationPlan, migrationFingerprintMatches, digest } from './lib/database-migration-safety.mjs';

const mode = process.argv[2];
assert(['preflight', 'apply', 'verify'].includes(mode), 'Choose preflight, apply or verify');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
const item = schemaMigrationPlan().find(m => m.name === '202611250002_veo_editor_routing_read.sql');assert(item);
const oldSql = item.sql.match(/old_sql text:='([^']+)'/)[1], newSql = item.sql.match(/\$replacement\$([\s\S]*?)\$replacement\$/)[1];
const db = new pg.Client({ connectionString: env.DATABASE_POOLER_URL_6543 || target.connectionString,
    ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, query_timeout: 12000, application_name: 'veo-editor-routing-read' });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project, migration: item.name, sha256: item.sha256,
    business_records_modified: 0, indexes_created: 0, schema_reload_requested: false, checks: [] };
const signatures = ['veo_automatic_intake_tick(uuid,timestamptz)', 'veo_dispatch_editor_allowed(uuid,uuid,uuid,bigint,timestamptz)',
    'veo_dispatch_editor_allowed_before_discipline(uuid,uuid,uuid,bigint,timestamptz)'];
const properties = async () => (await db.query(`SELECT oid::regprocedure::text signature,oid,proowner,proacl,provolatile,prosecdef,proconfig,prosrc,pg_get_function_arguments(oid) arguments
    FROM pg_proc WHERE oid=ANY($1::regprocedure[]) ORDER BY oid`, [signatures])).rows;
try {
    await db.connect();
    await db.query(mode === 'verify' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ');
    await db.query("SET LOCAL statement_timeout='8s';SET LOCAL lock_timeout='1s';SET LOCAL jit=off");
    const health = (await db.query('SELECT veo_storage_status() value')).rows[0].value;
    assert(health.metrics_fresh && health.resource_metrics_fresh && !health.resource_pressure && health.disk_available_bytes > 1000000000, 'Fresh diagnostic capacity is required');
    const before = await properties();assert.equal(before.length, 3);
    const installed = (await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations WHERE filename=$1', [item.name])).rows[0];
    if (installed) assert(migrationFingerprintMatches(installed, item, project), 'Installed migration differs');
    if (!installed) {
        assert.notEqual(mode, 'verify', 'Migration is not installed');
        if (mode === 'apply') {
            const preflight = JSON.parse(fs.readFileSync('.vercel/editor-routing-read-preflight.json', 'utf8'));
            assert(preflight.passed && preflight.project === project && preflight.sha256 === item.sha256 && Date.now() - Date.parse(preflight.at) < 3600000, 'Matching successful preflight required');
        }
        assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'Another schema change is active');
        await db.query(item.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)', [item.name, item.sha256, project]);
    }
    const after = await properties();
    for (let i = 0; i < before.length; i++) {
        const { prosrc: oldBody, ...oldAuthority } = before[i], { prosrc: newBody, ...newAuthority } = after[i];
        assert.deepEqual(newAuthority, oldAuthority, 'Function authority or settings changed');
        if (!before[i].signature.startsWith('veo_automatic_intake_tick(')) assert.equal(newBody, oldBody, 'Canonical eligibility changed');
    }
    const definition = (await db.query("SELECT pg_get_functiondef('veo_automatic_intake_tick(uuid,timestamptz)'::regprocedure) definition")).rows[0].definition;
    assert(definition.includes(newSql), 'Routing prefilter is not installed');
    const route = definition.match(/ SELECT t\.id team_id[\s\S]*?t\.id LIMIT 1;/)[0].replace(' INTO route', '')
        .replaceAll('inquiry.page_id', '$1').replaceAll('p_tenant', '$2').replaceAll('p_now', '$3');
    const originalRoute = route.replace(newSql.replaceAll('inquiry.page_id', '$1').replaceAll('p_now', '$3'), oldSql.replaceAll('inquiry.page_id', '$1').replaceAll('p_now', '$3'));
    assert.notEqual(route, originalRoute, 'Baseline route was not reconstructed');
    const tenant = (await db.query('SELECT tenant_id FROM veo_intake_auto_policy WHERE enabled LIMIT 1')).rows[0];assert(tenant);
    const pages = (await db.query('SELECT DISTINCT r.page_id FROM veo_team_telegram_pages r JOIN veo_teams t ON t.id=r.team_id WHERE t.tenant_id=$1 ORDER BY r.page_id LIMIT 3', [tenant.tenant_id])).rows;
    const now = new Date();
    for (const page of pages) {
        const args = [page.page_id, tenant.tenant_id, now], started = Date.now();
        const baseline = (await db.query(originalRoute, args)).rows, beforeMs = Date.now() - started;
        const next = Date.now(), optimized = (await db.query(route, args)).rows;
        assert.deepEqual(optimized, baseline, 'A representative route changed');
        report.checks.push({ page_hash: digest(page.page_id), baseline_ms: beforeMs, optimized_ms: Date.now() - next, decision_preserved: true });
    }
    if (mode === 'preflight') {
        // SQL only queues records; inspect the full tick in this transaction
        // and unconditionally roll it back. Apply never invokes a live tick.
        const unsafe = await db.query("SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN('public','app_private') AND p.proname LIKE 'veo_%' AND p.prosrc ~* '(net\\.|http_post|http_get|dblink|pg_notify)' LIMIT 1");
        assert.equal(unsafe.rowCount, 0, 'External SQL side effects require review');
        const start = Date.now();
        const simulated = (await db.query('SELECT veo_automatic_intake_tick($1) value', [tenant.tenant_id])).rows[0].value;
        report.simulation = { ms: Date.now() - start, would_announce: simulated.new_announcements, would_offer: simulated.offered, rolled_back: true };
    }
    report.authority_preserved = true;
    await db.query(mode === 'apply' ? 'COMMIT' : 'ROLLBACK');
    report.passed = true;
} catch (error) {
    await db.query('ROLLBACK').catch(() => {});report.passed = false;report.error = error.message;report.code = error.code;process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    fs.writeFileSync('.vercel/editor-routing-read-' + mode + '.json', JSON.stringify(report, null, 2));console.log(JSON.stringify(report));
}
