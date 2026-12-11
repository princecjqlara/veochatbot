// Change the worker-selection predicate only. Verification executes SELECTs,
// never the intake dispatcher, offer creation, or customer-message delivery.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, schemaMigrationPlan, migrationFingerprintMatches, digest } from './lib/database-migration-safety.mjs';

const mode = process.argv[2];
assert(['preflight', 'apply', 'verify'].includes(mode), 'Choose preflight, apply or verify');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
const item = schemaMigrationPlan().find(m => m.name === '202612010001_veo_editor_selection_capacity.sql');assert(item);
const oldSql = item.sql.match(/old_sql text:='([^']+)'/)[1];
const newSql = item.sql.match(/\$replacement\$([\s\S]*?)\$replacement\$/)[1];
const signatures = ['veo_automatic_intake_tick(uuid,timestamptz)', 'veo_dispatch_editor_allowed(uuid,uuid,uuid,bigint,timestamptz)',
    'veo_dispatch_editor_allowed_before_discipline(uuid,uuid,uuid,bigint,timestamptz)'];
const db = new pg.Client({ connectionString: env.DATABASE_POOLER_URL_6543 || target.connectionString,
    ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 8000, query_timeout: 10000,
    application_name: 'veo-editor-selection-capacity' });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project, migration: item.name, sha256: item.sha256,
    business_records_modified: 0, customer_messages_requested: 0, indexes_created: 0, checks: [] };
const properties = async () => (await db.query(`SELECT oid::regprocedure::text signature,oid,proowner,proacl,provolatile,prosecdef,proconfig,prosrc,
    pg_get_function_arguments(oid) arguments FROM pg_proc WHERE oid=ANY($1::regprocedure[]) ORDER BY oid`, [signatures])).rows;
try {
    await db.connect();
    await db.query(mode === 'verify' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ');
    await db.query("SET LOCAL statement_timeout='8s'; SET LOCAL lock_timeout='1s'; SET LOCAL jit=off");
    const before = await properties();assert.equal(before.length, 3);
    const tick = before.find(fn => fn.signature.startsWith('veo_automatic_intake_tick('));
    const installed = (await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations WHERE filename=$1', [item.name])).rows[0];
    if (installed) assert(migrationFingerprintMatches(installed, item, project), 'Installed migration differs');
    if (!installed) {
        assert.notEqual(mode, 'verify', 'Migration is not installed');
        if (mode === 'apply') {
            const preflight = JSON.parse(fs.readFileSync('.vercel/editor-selection-capacity-preflight.json', 'utf8'));
            assert(preflight.passed && preflight.project === project && preflight.sha256 === item.sha256 &&
                Date.now() - Date.parse(preflight.at) < 3600000, 'Matching recent successful preflight required');
            assert.equal(digest(tick.prosrc), preflight.original_source_sha256, 'Intake implementation changed since preflight');
        }
        assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'Another schema change is active');
        await db.query(item.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)', [item.name, item.sha256, project]);
    }
    const after = await properties();
    for (let i = 0; i < before.length; i++) {
        const { prosrc: oldBody, ...oldAuthority } = before[i], { prosrc: newBody, ...newAuthority } = after[i];
        assert.deepEqual(newAuthority, oldAuthority, 'Function authority or settings changed');
        if (before[i].signature.startsWith('veo_automatic_intake_tick(')) {
            assert.equal(newBody, oldBody.includes(oldSql) ? oldBody.replace(oldSql, newSql) : oldBody, 'Unexpected intake changes');
        } else assert.equal(newBody, oldBody, 'Canonical eligibility changed');
    }
    const optimized = after.find(fn => fn.signature.startsWith('veo_automatic_intake_tick(')).prosrc;
    assert(optimized.includes(newSql) && !optimized.includes(oldSql), 'Selection prefilter is missing');
    const selection = optimized.match(/SELECT a.user_id INTO worker FROM[\s\S]*? LIMIT 1;/)[0].replace(' INTO worker', '');
    const originalSelection = selection.replace(newSql, oldSql);
    function parameters(sql) {
        return sql.replaceAll('p_now', '$1::timestamptz').replaceAll('d.team_id', '$2::uuid')
            .replaceAll('d.page_id', '$3::uuid').replaceAll('d.chat_id', '$4::bigint').replaceAll('d.id', '$5::uuid')
            .replaceAll('policy.wait_anchor', '$6::text').replaceAll('policy.wait_minutes', '$7::int');
    }
    const samples = (await db.query(`SELECT DISTINCT ON(d.team_id) d.id,d.team_id,d.page_id,d.chat_id,p.wait_anchor,p.wait_minutes
        FROM veo_intake_dispatch d JOIN veo_intake_auto_policy p ON p.tenant_id=d.tenant_id
        WHERE d.status IN('waiting','offered') AND p.enabled ORDER BY d.team_id,d.checked_at NULLS FIRST,d.id LIMIT 8`)).rows;
    assert(samples.length > 0, 'Representative queued inquiries required');
    const now = new Date();
    for (const sample of samples) {
        const args = [now, sample.team_id, sample.page_id, sample.chat_id, sample.id, sample.wait_anchor, sample.wait_minutes];
        const start = Date.now(), baseline = (await db.query(parameters(originalSelection), args)).rows;
        const baselineMs = Date.now() - start, next = Date.now();
        const result = (await db.query(parameters(selection), args)).rows;
        const optimizedMs = Date.now() - next;
        assert.deepEqual(result, baseline, 'Editor selection or fair turn changed');
        report.checks.push({ team_hash: digest(sample.team_id), baseline_ms: baselineMs, optimized_ms: optimizedMs,
            decision_preserved: true });
    }
    report.original_source_sha256 = digest(tick.prosrc);
    report.installed_source_sha256 = digest(optimized);
    report.authority_preserved = true;
    // Retain the original function privately for an exact source rollback.
    if (mode === 'preflight') {
        const definition = (await db.query("SELECT pg_get_functiondef('veo_automatic_intake_tick(uuid,timestamptz)'::regprocedure) definition")).rows[0].definition;
        fs.writeFileSync('.vercel/editor-selection-capacity-original.sql', definition.replace(newSql, oldSql));
    }
    await db.query(mode === 'apply' ? 'COMMIT' : 'ROLLBACK');
    report.passed = true;
} catch (error) {
    await db.query('ROLLBACK').catch(() => {});report.passed = false;report.error = error.message;report.code = error.code;process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    fs.mkdirSync('.vercel', { recursive: true });
    fs.writeFileSync('.vercel/editor-selection-capacity-' + mode + '.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
