import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, schemaMigrationPlan, migrationFingerprintMatches } from './lib/database-migration-safety.mjs';

const mode = process.argv[2];
assert(['preflight', 'apply', 'verify'].includes(mode), 'Choose preflight, apply or verify');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
assertProjectCredentials(env, project);
const item = schemaMigrationPlan().find(m => m.name === '202611280001_veo_salary_eligibility_deduplicate.sql');
assert(item);
const db = new pg.Client({ connectionString: env.DATABASE_POOLER_URL_6543, ssl: { rejectUnauthorized: false },
    application_name: 'veo-receipt-trigger-recovery', connectionTimeoutMillis: 8000, query_timeout: 10000, statement_timeout: 8000 });
const report = { at: new Date().toISOString(), mode, project, migration: item.name, sha256: item.sha256,
    financial_records_committed: 0, customer_messages_requested: 0, approval_probes: [] };
const properties = async () => (await db.query(`SELECT oid,proowner,proacl,provolatile,prosecdef,proconfig,prorettype,pronargs
    FROM pg_proc WHERE oid='veo_salary_eligibility_changed()'::regprocedure`)).rows[0];
try {
    await db.connect();
    await db.query(mode === 'verify' ? 'BEGIN READ ONLY' : 'BEGIN');
    await db.query("SET LOCAL lock_timeout='1s';SET LOCAL statement_timeout='8s';SET LOCAL jit=off");
    const before = await properties();
    const installed = (await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations WHERE filename=$1', [item.name])).rows[0];
    if (installed) assert(migrationFingerprintMatches(installed, item, project), 'Installed migration differs');
    else {
        assert.notEqual(mode, 'verify', 'Receipt trigger migration is not installed');
        if (mode === 'apply') {
            const preflight = JSON.parse(fs.readFileSync('.vercel/receipt-trigger-preflight.json', 'utf8'));
            assert(preflight.passed && preflight.project === project && preflight.sha256 === item.sha256 && Date.now() - Date.parse(preflight.at) < 3600000,
                'Matching recent successful preflight required');
        }
        assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'Another schema change is active');
        await db.query(item.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)', [item.name, item.sha256, project]);
    }
    assert.deepEqual(await properties(), before, 'Trigger authority or settings changed');
    const source = (await db.query("SELECT prosrc FROM pg_proc WHERE oid='veo_salary_eligibility_changed()'::regprocedure")).rows[0].prosrc;
    assert(source.includes('SELECT DISTINCT seller_id,'), 'Salary reconciliation must deduplicate seller/date keys');
    if (mode === 'preflight') {
        const unsafe = await db.query("SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN('public','app_private') AND p.proname LIKE 'veo_%' AND p.prosrc ~* '(net\\.|http_post|http_get|dblink|pg_notify)' LIMIT 1");
        assert.equal(unsafe.rowCount, 0, 'Review external database effects before probing');
        const rows = (await db.query(`SELECT id,veo_team_auto_approver(id) approver FROM veo_deal_reviews
            WHERE status='pending' AND deleted_at IS NULL AND auto_approval_error IS NOT NULL LIMIT 5`)).rows;
        for (const row of rows.filter(r => r.approver)) {
            await db.query('SAVEPOINT receipt_probe');
            try {
                const result = (await db.query("SELECT veo_review_deal($1,$2,'approve',true,true,true,'Uncommitted verification; rolled back') v", [row.approver, row.id])).rows[0].v;
                assert.equal(result.status, 'approved');
                report.approval_probes.push({ review_id: row.id, would_approve: true, rolled_back: true });
            } finally { await db.query('ROLLBACK TO SAVEPOINT receipt_probe'); await db.query('RELEASE SAVEPOINT receipt_probe'); }
        }
    }
    await db.query(mode === 'apply' ? 'COMMIT' : 'ROLLBACK');
    report.authority_preserved = true; report.passed = true;
} catch (error) {
    await db.query('ROLLBACK').catch(() => {}); report.passed = false; report.error = error.message; report.code = error.code; process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    fs.writeFileSync('.vercel/receipt-trigger-' + mode + '.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
