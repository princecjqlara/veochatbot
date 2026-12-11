import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, schemaMigrationPlan, migrationFingerprintMatches } from './lib/database-migration-safety.mjs';
import { retiredLaneCleanupSql } from './lib/completed-event-lane-cleanup.mjs';

const mode = process.argv[2];
assert(['preflight', 'apply', 'cleanup', 'verify', 'vacuum'].includes(mode), 'Choose preflight, apply, cleanup, verify or vacuum');
const dir = '.vercel/message-dedup-20261202';fs.mkdirSync(dir, { recursive: true });
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
assertProjectCredentials(env, project);assert(env.DATABASE_POOLER_URL_5432, 'Session-pooler credentials required');
const item = schemaMigrationPlan().find(m => m.name === '202612020001_veo_completed_event_lane_storage.sql');assert(item);
const db = new pg.Client({ connectionString: env.DATABASE_POOLER_URL_5432, ssl: { rejectUnauthorized: false },
    application_name: 'veo-completed-event-lane-storage', connectionTimeoutMillis: 8000, query_timeout: 65000 });
db.on('error', () => {});
const maintenanceNotices = [];
db.on('notice', notice => { if (mode === 'vacuum') maintenanceNotices.push({ code: notice.code, message: notice.message }); });
const report = { at: new Date().toISOString(), mode, project, migration: item.name, sha256: item.sha256,
    messages_deleted: 0, message_payloads_modified: 0, financial_records_modified: 0, photo_files_modified: 0, customer_messages_requested: 0 };
const record = () => fs.writeFileSync(dir + '/release-' + mode + '.json', JSON.stringify(report, null, 2));
let cleanupLock = false;
const authority = async () => ({
    table: (await db.query(`SELECT oid,relfilenode,relowner,relacl,relrowsecurity FROM pg_class WHERE oid='veo_event_inbox'::regclass`)).rows,
    indexes: (await db.query(`SELECT indexrelid,indisvalid,indisready,pg_get_indexdef(indexrelid) definition FROM pg_index WHERE indrelid='veo_event_inbox'::regclass ORDER BY indexrelid`)).rows,
    functions: (await db.query(`SELECT oid,proname,md5(pg_get_functiondef(oid)) definition_hash,proacl,proowner FROM pg_proc
      WHERE pronamespace='public'::regnamespace AND proname IN('veo_ingest_event','veo_claim_events','veo_calendar_capture_message','veo_demographic_event','veo_storage_maintenance') ORDER BY oid`)).rows,
    triggers: (await db.query(`SELECT tgname,pg_get_triggerdef(oid) definition FROM pg_trigger WHERE tgrelid='veo_event_inbox'::regclass
      AND NOT tgisinternal AND tgname<>'veo_event_conversation_lane' ORDER BY tgname`)).rows
});
async function capacity() {
    const h = (await db.query('SELECT veo_storage_status() health')).rows[0].health;report.last_health = h;
    assert(h.metrics_fresh && h.resource_metrics_fresh && h.resource_pressure === false, 'Wait for fresh healthy resources');
    assert(h.resources.memory_available_bytes >= 96 * 1048576 && h.disk_available_bytes > 768 * 1048576, 'Wait for physical memory/disk headroom');
}
const fingerprint = alias => `encode(extensions.digest((to_jsonb(${alias})-'conversation_key')::text,'sha256'),'hex')`;
const cleanupSql = retiredLaneCleanupSql;
async function probeCleanup(limit = 100) {
    const row = (await db.query("SELECT ctid::text position FROM veo_event_inbox WHERE status='done' AND payload='{}'::jsonb AND conversation_key IS NOT NULL LIMIT 1")).rows[0];
    assert(row, 'No eligible retired row is available for the rollback probe');
    const page = Number(/^\((\d+),/.exec(row.position)[1]);
    return (await db.query(cleanupSql, [`(${page},0)`, `(${page + 64},0)`, limit])).rows[0];
}
async function installed() {
    const r = (await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations WHERE filename=$1', [item.name])).rows[0];
    assert(migrationFingerprintMatches(r, item, project), 'The matching storage migration must be installed');
}
async function verifyStructure() {
    const before = JSON.parse(fs.readFileSync(dir + '/release-preflight.json', 'utf8'));
    assert(before.passed && before.sha256 === item.sha256);
    assert.deepEqual(await authority(), before.authority_before, 'History, queue functions, table file, indexes or permissions changed');
    const row = (await db.query(`SELECT a.attgenerated,pg_get_triggerdef(t.oid) definition,p.prosecdef,p.proconfig,p.prosrc,p.proowner,
      has_function_privilege('anon',p.oid,'EXECUTE') anon,has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,
      has_function_privilege('service_role',p.oid,'EXECUTE') service
      FROM pg_attribute a JOIN pg_trigger t ON t.tgrelid=a.attrelid AND t.tgname='veo_event_conversation_lane'
      JOIN pg_proc p ON p.oid=t.tgfoid WHERE a.attrelid='veo_event_inbox'::regclass AND a.attname='conversation_key' AND t.tgenabled='O'`)).rows[0];
    assert(row && row.attgenerated === '' && row.prosecdef, 'Canonical lane trigger unavailable');
    assert.equal(row.prosrc, item.sql.match(/AS \$\$([\s\S]*?)\$\$;/)[1], 'Lane trigger implementation changed');
    assert.deepEqual(row.proconfig, ['search_path=pg_catalog']);
    assert.equal(row.proowner, before.authority_before.table[0].relowner);
    assert(!row.anon && !row.authenticated && !row.service, 'A private trigger gained direct access');
    assert.equal(row.definition, 'CREATE TRIGGER veo_event_conversation_lane BEFORE INSERT OR UPDATE ON public.veo_event_inbox FOR EACH ROW EXECUTE FUNCTION app_private.veo_event_conversation_lane()');
    report.authority_and_heap_preserved = true;
}
try {
    await db.connect();
    await db.query("SET statement_timeout='8s';SET lock_timeout='1s';SET idle_in_transaction_session_timeout='5s';SET work_mem='2MB';SET jit=off");
    report.database_before = Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes);
    if (mode === 'preflight' || mode === 'apply') {
        await capacity();
        report.authority_before = await authority();
        await db.query('BEGIN');
        assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held, 'Another schema release is active');
        const receipt = (await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations WHERE filename=$1', [item.name])).rows[0];
        if (receipt) assert(migrationFingerprintMatches(receipt, item, project), 'Installed migration differs');
        if (mode === 'apply' && !receipt) {
            const preflight = JSON.parse(fs.readFileSync(dir + '/release-preflight.json', 'utf8'));
            assert(preflight.passed && preflight.sha256 === item.sha256 && Date.now() - Date.parse(preflight.at) < 3600000, 'Matching recent preflight required');
            assert.deepEqual(report.authority_before, preflight.authority_before, 'Implementation changed since preflight');
        }
        await db.query(item.sql);
        assert.deepEqual(await authority(), report.authority_before, 'Migration changed protected history/queue definitions');
        if (mode === 'preflight') {
            report.retired_probe = await probeCleanup();
            assert(report.retired_probe.normalized > 0 && report.retired_probe.preserved, 'Retired-row preservation probe failed');
            delete report.retired_probe.cursor;
            const pending = (await db.query(`WITH rows AS MATERIALIZED(SELECT i.event_key,${fingerprint('i')} hash,i.conversation_key lane
                FROM veo_event_inbox i WHERE status<>'done' ORDER BY event_key LIMIT 10 FOR UPDATE SKIP LOCKED), changed AS(
                UPDATE veo_event_inbox i SET conversation_key=NULL FROM rows r WHERE i.event_key=r.event_key
                RETURNING i.event_key,i.conversation_key,${fingerprint('i')} hash)
                SELECT count(*)::int rows,coalesce(bool_and(r.hash=c.hash AND r.lane=c.conversation_key),true) preserved
                FROM rows r JOIN changed c USING(event_key)`)).rows[0];
            assert(pending.preserved, 'Pending lane behavior changed');report.pending_probe = pending;
            await db.query('ROLLBACK');report.rolled_back = true;
        } else {
            if (!receipt) await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)', [item.name, item.sha256, project]);
            await db.query('COMMIT');report.authority_and_heap_preserved = true;
        }
    } else {
        await installed();await verifyStructure();
        if (mode === 'cleanup') {
            cleanupLock = (await db.query("SELECT pg_try_advisory_lock(hashtextextended('veo-completed-event-lane-cleanup',0)) held")).rows[0].held;
            assert(cleanupLock, 'A completed-lane cleanup is already active');
            await capacity();
            const progressFile = dir + '/cleanup-progress.json';
            const progress = fs.existsSync(progressFile) ? JSON.parse(fs.readFileSync(progressFile, 'utf8')) : {
                project, sha256: item.sha256, started_at: new Date().toISOString(), cursor: '', rows_normalized: 0, routing_bytes_removed: 0, row_bytes_reduced: 0, batches: 0
            };
            assert(progress.project === project && progress.sha256 === item.sha256, 'Cleanup checkpoint differs');
            progress.iterations ??= progress.batches;
            progress.block_span ??= 512;
            if (progress.scan_mode !== 'heap_blocks') {
                progress.scan_mode = 'heap_blocks';progress.block = 0;delete progress.cursor;
                progress.block_limit = Number((await db.query("SELECT ceil(pg_relation_size('veo_event_inbox')::numeric/current_setting('block_size')::int)::bigint pages")).rows[0].pages);
                // Prove the new batch shape before committing any such batch.
                await db.query('BEGIN');
                try { const probe = await probeCleanup();assert(probe.preserved && probe.normalized > 0); }
                finally { await db.query('ROLLBACK'); }
            }
            const deadline = Date.now() + 180000;let busy = 0;
            try {
                while (!progress.complete && !progress.sweep_complete && Date.now() < deadline) {
                    if (progress.iterations % 20 === 0) await capacity();
                    await db.query('BEGIN');
                    await db.query("SET LOCAL statement_timeout='4s';SET LOCAL lock_timeout='500ms'");
                    const held = (await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0)) held")).rows[0].held;
                    if (!held) { await db.query('ROLLBACK');assert(++busy < 4, 'Background capacity busy; resume later');await new Promise(resolve => setTimeout(resolve, 1000));continue; }
                    busy = 0;
                    const endBlock = Math.min(progress.block + progress.block_span, progress.block_limit);
                    let result;
                    try { result = (await db.query(cleanupSql, [`(${progress.block},0)`, `(${endBlock},0)`, 500])).rows[0]; }
                    catch (error) {
                        // A PostgreSQL statement timeout aborts this explicit
                        // transaction. Retry only after acknowledged rollback,
                        // retaining the same checkpoint and a smaller window.
                        if (error.code !== '57014' || progress.block_span <= 64) throw error;
                        await db.query('ROLLBACK');progress.block_span = Math.max(64, progress.block_span / 2);
                        fs.writeFileSync(progressFile, JSON.stringify(progress, null, 2));
                        await capacity();await new Promise(resolve => setTimeout(resolve, 2000));continue;
                    }
                    assert(result.preserved, 'A non-routing field changed; rollback the batch');
                    await db.query('COMMIT');
                    if (!result.normalized) {
                        progress.block = endBlock;
                        if (progress.block >= progress.block_limit) {
                            // The independent bounded verifier proves coverage,
                            // including rows skipped because they were locked.
                            progress.sweep_complete = true;
                        }
                    } else {
                        progress.rows_normalized += result.normalized;
                        progress.routing_bytes_removed += Number(result.routing_bytes_removed);progress.row_bytes_reduced += Number(result.row_bytes_reduced);progress.batches++;
                    }
                    progress.iterations++;
                    progress.checked_at = new Date().toISOString();fs.writeFileSync(progressFile, JSON.stringify(progress, null, 2));
                    if (progress.iterations % 20 === 0 || progress.sweep_complete || progress.complete) console.log(JSON.stringify({ normalized: progress.rows_normalized, routing_bytes_removed: progress.routing_bytes_removed, sweep_complete: !!progress.sweep_complete, complete: !!progress.complete }));
                    await new Promise(resolve => setTimeout(resolve, 250));
                }
            } finally { report.cleanup = { ...progress };delete report.cleanup.cursor; }
        } else if (mode === 'vacuum') {
            await capacity();
            const held = (await db.query("SELECT pg_try_advisory_lock(hashtextextended('veo-heavy-background-capacity',0)) held")).rows[0].held;
            assert(held, 'Background maintenance capacity is busy');
            await db.query("SET statement_timeout='60s';SET maintenance_work_mem='4MB';SET max_parallel_maintenance_workers=0");
            try { await db.query('VACUUM (SKIP_LOCKED TRUE,ANALYZE TRUE,TRUNCATE FALSE,PARALLEL 0) public.veo_event_inbox'); }
            finally { await db.query("SELECT pg_advisory_unlock(hashtextextended('veo-heavy-background-capacity',0))"); }
            report.vacuum_notices = maintenanceNotices;
            report.vacuum_completed = !maintenanceNotices.some(notice => /skipp/i.test(notice.message));
        } else {
            const pages = Number((await db.query("SELECT ceil(pg_relation_size('veo_event_inbox')::numeric/current_setting('block_size')::int)::bigint pages")).rows[0].pages);
            report.remaining = { retired_lanes: 0, missing_pending_lanes: 0 };
            report.verified_heap_blocks = 0;
            const remainingPlan = { at: new Date().toISOString(), project, sha256: item.sha256, total: 0, complete_scan: false };
            let firstRemainingBlock;
            await db.query("SET statement_timeout='4s'");
            for (let block = 0; block < pages; block += 64) {
                const end = Math.min(block + 64, pages);
                const counts = (await db.query(`SELECT count(*) FILTER(WHERE conversation_key IS NOT NULL AND status='done' AND payload='{}'::jsonb)::int retired_lanes,
                  count(*) FILTER(WHERE conversation_key IS NULL AND status<>'done')::int missing_pending_lanes
                  FROM veo_event_inbox WHERE ctid>=$1::tid AND ctid<$2::tid`, [`(${block},0)`, `(${end},0)`])).rows[0];
                report.remaining.retired_lanes += counts.retired_lanes;report.remaining.missing_pending_lanes += counts.missing_pending_lanes;
                report.verified_heap_blocks = end;
                if (counts.retired_lanes) {
                    firstRemainingBlock ??= block;remainingPlan.total += counts.retired_lanes;
                }
                if (end % 4096 === 0) console.log(JSON.stringify({ verified_blocks: end, total_blocks: pages }));
            }
            remainingPlan.complete_scan = true;fs.writeFileSync(dir + '/remaining-plan.json', JSON.stringify(remainingPlan, null, 2));
            if (firstRemainingBlock !== undefined) {
                const progressFile = dir + '/cleanup-progress.json', progress = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
                progress.block = firstRemainingBlock;progress.block_limit = pages;progress.block_span = 64;
                progress.sweep_complete = false;progress.complete = false;fs.writeFileSync(progressFile, JSON.stringify(progress, null, 2));
            }
            assert.equal(report.remaining.retired_lanes, 0, 'Retired cleanup is incomplete');assert.equal(report.remaining.missing_pending_lanes, 0, 'A pending lane is unavailable');
            const progressFile = dir + '/cleanup-progress.json', progress = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
            progress.complete = true;progress.sweep_complete = true;progress.verified_at = new Date().toISOString();
            fs.writeFileSync(progressFile, JSON.stringify(progress, null, 2));
        }
    }
    report.passed = true;
} catch (error) {
    await db.query('ROLLBACK').catch(() => {});report.passed = false;report.error = error.message;report.code = error.code;process.exitCode = 1;
} finally {
    if (cleanupLock) await db.query("SELECT pg_advisory_unlock(hashtextextended('veo-completed-event-lane-cleanup',0))").catch(() => {});
    try { report.database_after = Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes); } catch {}
    await db.end().catch(() => {});report.finished_at = new Date().toISOString();record();
    console.log(JSON.stringify({ mode, passed: report.passed, retired_probe: report.retired_probe, pending_probe: report.pending_probe,
        cleanup: report.cleanup, remaining: report.remaining, database_before: report.database_before, database_after: report.database_after, error: report.error, code: report.code }));
}
