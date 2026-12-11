// Change only the event-claim selection. Preflight executes SELECTs and the
// claimant inside a rolled-back transaction; apply requires a recent matching
// preflight and swaps the function in one transaction. Verification re-checks
// authority, selection equivalence and performance read-only.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, schemaMigrationPlan, migrationFingerprintMatches, digest } from './lib/database-migration-safety.mjs';

const mode = process.argv[2];
assert(['preflight', 'apply', 'verify'].includes(mode), 'Choose preflight, apply or verify');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
const item = schemaMigrationPlan().find(m => m.name === '202612080001_veo_bounded_event_claim_priority.sql'); assert(item);
const db = new pg.Client({ connectionString: env.DATABASE_POOLER_URL_6543 || target.connectionString,
    ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, query_timeout: 20000,
    application_name: 'veo-bounded-event-claim' });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project, migration: item.name, sha256: item.sha256,
    business_records_modified: 0, indexes_created: 0, checks: [] };
const signature = 'veo_claim_events(integer)';
const properties = async () => (await db.query(`SELECT oid::regprocedure::text signature,oid,proowner,proacl,provolatile,prosecdef,proconfig,prosrc,
    pg_get_function_arguments(oid) arguments FROM pg_proc WHERE oid=$1::regprocedure`, [signature])).rows;
try {
    await db.connect();
    await db.query(mode === 'verify' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ');
    await db.query("SET LOCAL statement_timeout='15s'; SET LOCAL lock_timeout='2s'; SET LOCAL jit=off");
    const health = (await db.query('SELECT veo_storage_status() value')).rows[0].value;
    assert(health.metrics_fresh && health.resource_metrics_fresh && health.resource_pressure === false,
        'Fresh healthy host resources are required');
    const before = await properties(); assert.equal(before.length, 1);
    const installed = (await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations WHERE filename=$1', [item.name])).rows[0];
    if (installed) assert(migrationFingerprintMatches(installed, item, project), 'Installed migration differs');
    if (!installed) {
        assert.notEqual(mode, 'verify', 'Migration is not installed');
        if (mode === 'apply') {
            const preflight = JSON.parse(fs.readFileSync('.vercel/bounded-event-claim-preflight.json', 'utf8'));
            assert(preflight.passed && preflight.project === project && preflight.sha256 === item.sha256 &&
                Date.now() - Date.parse(preflight.at) < 3600000, 'Matching recent successful preflight required');
            assert.equal(digest(before[0].prosrc), preflight.original_source_sha256, 'Claim implementation changed since preflight');
        }
        assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'Another schema change is active');
        await db.query(item.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)', [item.name, item.sha256, project]);
    }
    const after = await properties();
    const { prosrc: oldBody, ...oldAuthority } = before[0], { prosrc: newBody, ...newAuthority } = after[0];
    assert.deepEqual(newAuthority, oldAuthority, 'Function authority or settings changed');
    report.original_source_sha256 = digest(oldBody);
    report.installed_source_sha256 = digest(newBody);
    // Both claimants must agree on what a live drain would claim, in order.
    const compare = async () => {
        const states = ['queued', 'processing', 'done'], lanes = 14;
        const created = [];
        const pageRow = (await db.query('SELECT id FROM pages WHERE veo_enabled ORDER BY id LIMIT 1')).rows[0];
        assert(pageRow, 'An enabled Page is required for representative selection');
        for (let lane = 0; lane < lanes; lane++) {
            const client = 'audit-client-' + lane;
            for (const [kind, echo] of [['echo', true], ['customer', false]]) {
                const key = 'claim-compare:' + lane + ':' + kind;
                const payload = { object: 'page', entry: [{ id: 'compare', messaging: [{ sender: { id: echo ? 'compare-page' : client },
                    recipient: { id: echo ? client : 'compare-page' }, message: { mid: key, ...(echo ? { is_echo: true } : {}) } }] }] };
                await db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,received_at,payload,status,next_attempt_at)
                    VALUES($1,$2,now(),now()-(100-lane*2)::int*interval '1 second',$3,$4,now())`,
                    [key, pageRow.id, JSON.stringify(payload), states[(lane + (echo ? 0 : 1)) % 3]]);
                if (lane % 5 === 0 && kind === 'customer') await db.query(
                    "UPDATE veo_event_inbox SET next_attempt_at=now()+interval '1 hour' WHERE event_key=$1", [key]);
                if (lane % 7 === 0 && kind === 'echo') await db.query(
                    "UPDATE veo_event_inbox SET status='processing',lease_until=now()+interval '30 minutes' WHERE event_key=$1", [key]);
                created.push(key);
            }
        }
        const former = `WITH waiting AS MATERIALIZED(SELECT DISTINCT conversation_key FROM veo_event_inbox
            WHERE status<>'done' AND veo_event_is_customer_message(payload)),
            due AS(SELECT i.event_key FROM veo_event_inbox i JOIN pages p ON p.id=i.page_id AND p.veo_enabled
            LEFT JOIN waiting w ON w.conversation_key=i.conversation_key
            WHERE(i.status='queued' OR(i.status='processing' AND i.lease_until<now())) AND i.next_attempt_at<=now()
            AND NOT EXISTS(SELECT 1 FROM veo_event_inbox earlier WHERE earlier.conversation_key=i.conversation_key
             AND earlier.status<>'done' AND(earlier.received_at,earlier.event_key)<(i.received_at,i.event_key))
            ORDER BY(w.conversation_key IS NOT NULL) DESC,i.received_at,i.event_key LIMIT 20)
            SELECT event_key FROM due`;
        const baselineStarted = Date.now();
        const baseline = (await db.query(former)).rows.map(row => row.event_key);
        const baselineMs = Date.now() - baselineStarted;
        const nextStarted = Date.now();
        const optimized = (await db.query('SELECT event_key FROM veo_claim_events(20)')).rows.map(row => row.event_key);
        const optimizedMs = Date.now() - nextStarted;
        assert.deepEqual(optimized, baseline, 'Claim selection or per-lane ordering changed');
        report.checks.push({ baseline_keys: baseline.length, baseline_ms: baselineMs, optimized_ms: optimizedMs,
            decision_preserved: true });
        for (const key of created) await db.query('DELETE FROM veo_event_inbox WHERE event_key=$1', [key]);
    };
    if (mode === 'preflight') await compare();
    report.authority_preserved = true;
    if (mode !== 'verify') {
        await db.query('ROLLBACK');
        report.passed = true;
    } else {
        await db.query('COMMIT');
        report.passed = true;
    }
} catch (error) {
    await db.query('ROLLBACK').catch(() => {}); report.passed = false; report.error = error.message; report.code = error.code; process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    fs.mkdirSync('.vercel', { recursive: true });
    fs.writeFileSync('.vercel/bounded-event-claim-' + mode + '.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
