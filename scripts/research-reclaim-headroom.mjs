// Aggregate-only research. No business DML, file mutation, vacuum or rewrite.
// Optional pgstattuple measurements are installed only in a rolled-back transaction.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';
import { archiveCapacityAvailable } from './lib/event-archive-local.mjs';

assert(process.argv[2] === '--inspect', 'Usage: node scripts/research-reclaim-headroom.mjs --inspect');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-reclaim-research', connectionTimeoutMillis: 8000, query_timeout: 2500 });
db.on('error', () => {});
const report = { at: new Date().toISOString(), project, business_rows_changed: 0, permanent_extensions_changed: 0,
    vercel_invocations: 0, file_requests: 0, measurements: [] };
const deadline = Date.now() + 25000;
async function capacity() {
    const h = (await db.query('SELECT veo_storage_status() h')).rows[0].h; report.health = h;
    return archiveCapacityAvailable(h);
}
try {
    await db.connect();
    await db.query("SET statement_timeout='1500ms';SET lock_timeout='200ms';SET work_mem='1MB';SET max_parallel_workers_per_gather=0;SET jit=off");
    report.capacity_available = await capacity();
    report.relations = (await db.query(`SELECT n.nspname schema,c.relname name,pg_relation_size(c.oid)::text heap_bytes,
        pg_table_size(c.oid)::text table_bytes,pg_indexes_size(c.oid)::text index_bytes,pg_total_relation_size(c.oid)::text total_bytes,
        c.reltuples::bigint::text estimated_rows,s.n_dead_tup::text estimated_dead_rows,s.last_autovacuum,s.last_autoanalyze
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_stat_user_tables s ON s.relid=c.oid
        WHERE c.relkind='r' AND n.nspname IN('public','app_private') ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 25`)).rows;
    report.archive_state = (await db.query('SELECT enabled,archived_rows,last_commit_at,heap_block FROM app_private.veo_event_archive_control WHERE singleton')).rows[0];
    report.disk_components = (await db.query(`SELECT pg_database_size(current_database())::text database_bytes,
        (SELECT coalesce(sum(size),0)::bigint::text FROM pg_ls_waldir()) wal_bytes`)).rows[0];
    if (report.capacity_available) {
        await db.query('BEGIN');
        try {
            report.pgstattuple_present_before = (await db.query("SELECT 1 FROM pg_extension WHERE extname='pgstattuple'")).rowCount > 0;
            await db.query('CREATE EXTENSION IF NOT EXISTS pgstattuple WITH SCHEMA extensions');
            for (const name of ['veo_calendar_messages', 'veo_event_inbox', 'veo_audit', 'veo_inquiry_history_jobs', 'outbound_message_events', 'chatbot_knowledge_chunks']) {
                if (Date.now() >= deadline || !await capacity()) { report.further_measurements_deferred = true; break; }
                await db.query('SAVEPOINT measurement');
                const start = performance.now();
                try {
                    const result = (await db.query('SELECT * FROM extensions.pgstattuple_approx($1::regclass)', ['public.' + name])).rows[0];
                    report.measurements.push({ name, ms: +(performance.now() - start).toFixed(2), ...result });
                } catch (error) { report.measurements.push({ name, code: error.code, ms: +(performance.now() - start).toFixed(2) }); }
                finally { await db.query('ROLLBACK TO measurement'); }
            }
        } finally { await db.query('ROLLBACK'); }
        const presentAfter = (await db.query("SELECT 1 FROM pg_extension WHERE extname='pgstattuple'")).rowCount > 0;
        assert.equal(presentAfter, report.pgstattuple_present_before, 'Diagnostic extension state changed');
        report.diagnostic_transaction_rolled_back = true;
    } else report.further_measurements_deferred = true;
    report.passed = true;
} catch (error) { report.passed = false; report.error_code = error.code || error.name; process.exitCode = 1; }
finally {
    await db.query('ROLLBACK').catch(() => {}); await db.end().catch(() => {});
    report.finished_at = new Date().toISOString();
    fs.mkdirSync('.vercel/reclaim-research-20261202', { recursive: true });
    fs.writeFileSync('.vercel/reclaim-research-20261202/headroom.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
