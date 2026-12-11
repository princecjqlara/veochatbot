// Compatible database-only repair. No webhook dispatch or customer messages.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, digest } from './lib/database-migration-safety.mjs';
const mode = process.argv[2];
assert(['preflight', 'apply', 'verify'].includes(mode), 'Choose preflight, apply or verify');
const directory = '.vercel/webhook-ingest-repair';fs.mkdirSync(directory, { recursive: true });
const file = 'supabase/migrations/202612030001_veo_webhook_ingest_batches.sql';
const source = fs.readFileSync(file, 'utf8'), sha256 = digest(source);
const validatedFiles = [file, 'src/lib/veo-events.ts', 'src/app/api/facebook/partner-webhook/route.ts',
    'src/app/api/facebook/partner-webhook/route.test.ts', 'src/lib/__tests__/veo-events.test.ts',
    'src/lib/__tests__/veo-webhook-ingest-batches-sql.test.ts', 'scripts/test-receipt-cleanup.mjs',
    'scripts/release-webhook-ingest.mjs'];
export const webhookRepairFingerprint = () => digest(JSON.stringify(validatedFiles.map(name => [name, digest(fs.readFileSync(name))])));
const sql = source.replace(/\r\n?/g, '\n').replace(/^\s*(BEGIN|COMMIT);\s*$/gm, '');
const project = 'mjuluaqrvbnycisnarzi';
const env = parseEnv(fs.readFileSync('.env.local', 'utf8'));
const target = assertProjectCredentials(env, project);
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-webhook-ingest-' + mode, connectionTimeoutMillis: 8000, query_timeout: 15000 });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project, migration_sha256: sha256,
    customer_messages_sent: 0, synthetic_events_committed: 0, business_rows_changed: 0 };
const definition = async () => (await db.query("SELECT pg_get_functiondef('veo_ingest_event(text,text,timestamptz,jsonb)'::regprocedure) definition")).rows[0].definition;
async function verify() {
    const permissions = (await db.query(`SELECT
      has_function_privilege('anon','veo_ingest_events(jsonb)','EXECUTE') anonymous,
      has_function_privilege('authenticated','veo_ingest_events(jsonb)','EXECUTE') authenticated,
      has_function_privilege('service_role','veo_ingest_events(jsonb)','EXECUTE') server`)).rows[0];
    assert.deepEqual(permissions, { anonymous: false, authenticated: false, server: true });
    const item = (await db.query(`SELECT i.event_key,p.fb_page_id,i.occurred_at::text,
      md5(to_jsonb(i)::text) fingerprint FROM veo_event_inbox i JOIN pages p ON p.id=i.page_id
      JOIN veo_tenants t ON t.id=p.veo_tenant_id WHERE p.veo_enabled AND i.occurred_at>=t.launch_at
      ORDER BY i.event_key LIMIT 1 FOR UPDATE OF i`)).rows[0];
    assert(item, 'An existing accepted event is required for a no-new-data canary');
    const event = { p_fb_page: item.fb_page_id, p_key: item.event_key, p_at: item.occurred_at, p_payload: {} };
    const result = (await db.query('SELECT veo_ingest_events($1) result', [JSON.stringify([event, event])])).rows[0].result;
    assert.deepEqual(result, { accepted: 2, ignored: 0 });
    const after = (await db.query('SELECT md5(to_jsonb(i)::text) fingerprint FROM veo_event_inbox i WHERE event_key=$1', [item.event_key])).rows[0].fingerprint;
    assert.equal(after, item.fingerprint, 'Existing event was changed by duplicate acceptance');
    const ignored = (await db.query('SELECT veo_ingest_events($1) result', [JSON.stringify([{ ...event, p_fb_page: '__unmapped_repair_canary__' }])])).rows[0].result;
    assert.deepEqual(ignored, { accepted: 0, ignored: 1 });
    return { permissions, duplicate_acceptance: result, unmapped_page: ignored, existing_event_unchanged: true, event_identity_sha256: digest(item.event_key) };
}
try {
    await db.connect();
    await db.query("SET statement_timeout='10s';SET lock_timeout='1s';SET work_mem='2MB'");
    report.before_sha256 = digest(await definition());
    const installed = (await db.query('SELECT sha256,project_ref FROM app_private.veobot_project_migrations WHERE filename=$1', [file.split('/').at(-1)])).rows[0];
    if (installed) assert(installed.sha256 === sha256 && installed.project_ref === project, 'Installed migration fingerprint differs');
    if (mode === 'apply') {
        const preflight = JSON.parse(fs.readFileSync(directory + '/preflight.json', 'utf8'));
        assert(preflight.passed && preflight.migration_sha256 === sha256 && Date.now() - Date.parse(preflight.at) < 3600000, 'A recent matching preflight is required');
        const checks = JSON.parse(fs.readFileSync(directory + '/validate-local.json', 'utf8'));
        assert(checks.passed && checks.fingerprint === webhookRepairFingerprint() && checks.checks.every(check => check.exit_code === 0),
            'Successful matching regression, types and production build checks required');
        if (!installed) assert.equal(report.before_sha256, preflight.before_sha256, 'Ingestion changed after preflight');
    }
    if (mode === 'verify') assert(installed, 'Migration is not installed');
    await db.query('BEGIN');
    try {
        assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'Schema maintenance is busy');
        if (mode !== 'verify' && !installed) {
            if (mode === 'preflight') fs.writeFileSync(directory + '/original-ingest.sql', await definition());
            await db.query(sql);
        }
        report.canary = await verify();
        report.after_sha256 = digest(await definition());
        if (mode === 'apply' && !installed) {
            await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)', [file.split('/').at(-1), sha256, project]);
            await db.query("NOTIFY pgrst,'reload schema'");
            await db.query('COMMIT');report.applied = true;
        } else { await db.query('ROLLBACK');report.rolled_back = true; }
    } catch (error) { await db.query('ROLLBACK');throw error; }
    if (mode === 'preflight' && !installed) assert.equal(digest(await definition()), report.before_sha256, 'Preflight did not restore the original function');
    report.passed = true;
} catch (error) { report.passed = false;report.error = error.message;report.code = error.code;process.exitCode = 1; }
finally {
    await db.end().catch(() => {});report.finished_at = new Date().toISOString();
    fs.writeFileSync(directory + '/' + mode + (report.passed ? '' : '-attempt') + '.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
}
