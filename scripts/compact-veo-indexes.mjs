// Supervised, lossless index compaction. No table rewrite, DELETE, photo API,
// retention change, workload replay, or blocking REINDEX fallback.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, sqlIdentifier } from './lib/database-migration-safety.mjs';

const mode = process.argv[2];
assert(['plan', 'apply', 'verify'].includes(mode), 'Choose plan, apply or verify');
const directory = '.vercel/compaction-20261201';
fs.mkdirSync(directory, { recursive: true });
const env = parseEnv(fs.readFileSync('.env.local', 'utf8'));
const target = assertProjectCredentials(env, 'mjuluaqrvbnycisnarzi');
// Session pooling is required for session advisory locks and maintenance SETs.
assert(env.DATABASE_POOLER_URL_5432, 'A verified session-pooler route is required');
const db = new pg.Client({ connectionString: env.DATABASE_POOLER_URL_5432,
    ssl: { rejectUnauthorized: false }, application_name: 'veo-lossless-index-compaction',
    connectionTimeoutMillis: 8000, query_timeout: 65000 });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project: target.project,
    business_records_deleted: 0, table_rewrites: 0, image_files_modified: 0, indexes: [] };
const allowed = new Set(['veo_event_inbox', 'veo_calendar_messages', 'contacts', 'ad_contact_sources']);
// A failed re-plan must not invalidate a successful plan used by a resumable run.
const save = () => fs.writeFileSync(directory + '/compact-' + mode +
    (mode === 'plan' && report.passed !== true ? '-attempt' : '') + '.json', JSON.stringify(report, null, 2));
let maintenanceLock = false, capacityLock = false;
const key = name => `hashtextextended('${name}',0)`;
async function inspect(name) {
    return (await db.query(`SELECT i.oid,x.indrelid table_oid,t.relname table_name,t.relfilenode heap_file,
        i.relowner,am.amname method,x.indisvalid valid,x.indisready ready,x.indislive live,
        x.indisprimary primary_key,x.indisunique unique_key,x.indisexclusion exclusion,x.indisreplident replica_identity,
        pg_get_indexdef(i.oid) definition,pg_relation_size(i.oid)::bigint bytes,
        (SELECT jsonb_agg(jsonb_build_object('name',c.conname,'definition',pg_get_constraintdef(c.oid)) ORDER BY c.conname)
         FROM pg_constraint c WHERE c.conindid=i.oid) constraints
        FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_class t ON t.oid=x.indrelid
        JOIN pg_am am ON am.oid=i.relam WHERE i.oid=to_regclass($1)`, ['public.' + name])).rows[0];
}
async function invalidIndexes() {
    return (await db.query(`SELECT c.relname name FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
        WHERE c.relnamespace='public'::regnamespace AND (NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive)`)).rows;
}
async function capacity(bytes) {
    const h = (await db.query('SELECT veo_storage_status() health')).rows[0].health;
    report.last_health = h;
    assert(h.metrics_fresh && h.resource_metrics_fresh && h.resource_pressure === false, 'Wait for fresh healthy host resources');
    assert(h.resources.memory_available_bytes >= 96 * 1048576 && h.resources.load_5m < h.resources.cpu_count * 1.25,
        'Wait for available memory and CPU');
    assert(h.disk_available_bytes > 512 * 1048576 + 2 * bytes, 'Insufficient temporary disk headroom');
    const response = await fetch(env.NEXT_PUBLIC_SUPABASE_URL + '/customer/v1/privileged/metrics', {
        headers: { Authorization: 'Basic ' + Buffer.from('service_role:' + env.SUPABASE_SERVICE_ROLE_KEY).toString('base64') },
        signal: AbortSignal.timeout(8000), cache: 'no-store'
    });
    assert(response.ok, 'Current host measurements are unavailable');
    const source = await response.text();assert(source.length < 5000000, 'Unexpected host measurements');
    const current = {};
    for (const line of source.split('\n')) {
        const match = /^(node_time_seconds|node_load1|node_memory_MemAvailable_bytes|node_memory_SwapFree_bytes)(?:\{[^}]*\})?\s+([\d.eE+-]+)/.exec(line);
        if (match) current[match[1]] = Number(match[2]);
    }
    report.last_resource_sample = current;
    const age = Date.now() / 1000 - current.node_time_seconds;
    assert(age >= -10 && age <= 90 && current.node_load1 < h.resources.cpu_count &&
        current.node_memory_MemAvailable_bytes >= 96 * 1048576 && current.node_memory_SwapFree_bytes > 128 * 1048576,
    'Current host measurements require deferring compaction');
    assert.equal((await db.query('SELECT 1 FROM pg_stat_progress_create_index')).rowCount, 0, 'Another index build is active');
    // An old snapshot can keep both index copies alive. Defer instead of
    // terminating sessions or holding up live requests to finish maintenance.
    assert.equal((await db.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND pid<>pg_backend_pid() AND xact_start<clock_timestamp()-interval '15 seconds' LIMIT 1`)).rowCount, 0,
    'An older transaction could delay compaction');
    return h;
}
async function photoSnapshot() {
    return (await db.query(`SELECT id,version,metadata->>'eTag' etag,metadata->>'size' size
        FROM storage.objects WHERE bucket_id='veo-conversation-submissions' ORDER BY id`)).rows;
}
function sameDefinition(a, b) {
    for (const field of ['table_oid', 'table_name', 'heap_file', 'relowner', 'method', 'primary_key', 'unique_key',
        'exclusion', 'replica_identity', 'definition', 'constraints']) assert.deepEqual(a[field], b[field], 'Index property changed: ' + field);
    assert(a.valid && a.ready && a.live, 'Index is unavailable after maintenance');
}
const canonical = definition => definition.replace(/^(CREATE(?: UNIQUE)? INDEX) [^ ]+ /, '$1 index ');
async function cleanupInterrupted(before, originalOids) {
    const current = await inspect(before.name);
    assert(current?.valid && current.ready, 'Original named index needs review');
    const rows = (await db.query(`SELECT i.oid,i.relname name,x.indisvalid valid,x.indisreplident replica_identity,
        pg_get_indexdef(i.oid) definition,EXISTS(SELECT 1 FROM pg_constraint c WHERE c.conindid=i.oid) constrained
        FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid WHERE x.indrelid=$1`, [before.table_oid])).rows;
    for (const row of rows) {
        if (row.valid || row.constrained || row.replica_identity || !/_cc(?:new|old)\d*$/.test(row.name) ||
            originalOids.includes(row.oid) && row.oid !== before.oid || canonical(row.definition) !== canonical(before.definition)) continue;
        await db.query('DROP INDEX CONCURRENTLY public.' + sqlIdentifier(row.name));
        report.interrupted_artifacts_removed = [...(report.interrupted_artifacts_removed || []), row.name];
    }
}
try {
    await db.connect();
    for (const sql of ["SET statement_timeout='60s'", "SET lock_timeout='1s'", "SET maintenance_work_mem='4MB'",
        "SET work_mem='2MB'", 'SET max_parallel_maintenance_workers=0', 'SET max_parallel_workers_per_gather=0', 'SET jit=off']) await db.query(sql);
    report.database_before = Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes);
    assert.deepEqual(await invalidIndexes(), [], 'An existing invalid index requires review');
    if (mode === 'plan') {
        const pageAudit = JSON.parse(fs.readFileSync(directory + '/page-audit.json', 'utf8'));
        const indexAudit = JSON.parse(fs.readFileSync(directory + '/index-audit.json', 'utf8'));
        assert(pageAudit.passed && indexAudit.passed && Date.now() - Date.parse(indexAudit.at) < 3600000, 'Recent successful page audits are required');
        const candidates = indexAudit.checks.filter(row => row.name);
        for (const check of pageAudit.checks.filter(row => row.name.endsWith('_pkey_index'))) {
            candidates.push({ name: check.name.slice(0, -6), ...check.rows[0], bytes: check.rows[0].index_size });
        }
        for (const candidate of candidates) {
            const estimated = Math.max(0, Number(candidate.bytes) - Number(candidate.leaf_pages) * 8192 * Number(candidate.avg_leaf_density) / 90 - 32768);
            if (estimated < 500000) continue;
            const before = await inspect(candidate.name);
            assert(before && allowed.has(before.table_name) && before.method === 'btree' && before.valid && before.ready && before.live && !before.exclusion && !before.replica_identity);
            assert(Math.abs(Number(before.bytes) - Number(candidate.bytes)) <= Math.max(65536, Number(candidate.bytes) * 0.02),
                'Index size changed since the density audit; collect fresh measurements');
            report.indexes.push({ name: candidate.name, ...before, estimated_savings_bytes: Math.round(estimated) });
        }
        report.indexes.sort((a, b) => b.estimated_savings_bytes - a.estimated_savings_bytes);
        report.estimated_savings_bytes = report.indexes.reduce((sum, row) => sum + row.estimated_savings_bytes, 0);
        report.health_before = await capacity(Math.max(...report.indexes.map(row => Number(row.bytes))));
    } else {
        const plan = JSON.parse(fs.readFileSync(directory + '/compact-plan.json', 'utf8'));
        assert(plan.passed && plan.project === target.project, 'Successful plan required');
        if (mode === 'apply') assert(Date.now() - Date.parse(plan.at) < 3600000, 'Refresh the compaction plan');
        report.plan_at = plan.at;
        if (mode === 'apply' && process.argv.includes('--resume')) {
            const previous = JSON.parse(fs.readFileSync(directory + '/compact-apply.json', 'utf8'));
            assert(previous.project === target.project && previous.plan_at === plan.at, 'Resume requires the same project and plan');
            report.indexes = previous.indexes;
        } else if (mode === 'apply' && fs.existsSync(directory + '/compact-apply.json')) {
            assert.equal(JSON.parse(fs.readFileSync(directory + '/compact-apply.json', 'utf8')).indexes.length, 0,
                'Use --resume to retain completed maintenance results');
        }
        const photos = await photoSnapshot();
        const completed = mode === 'verify' ? JSON.parse(fs.readFileSync(directory + '/compact-apply.json', 'utf8')) : null;
        if (mode === 'verify') assert(completed.passed, 'The compaction run is incomplete');
        if (mode === 'apply') {
            maintenanceLock = (await db.query(`SELECT pg_try_advisory_lock(${key('veo-lossless-index-compaction')}) held`)).rows[0].held;
            assert(maintenanceLock, 'Another compaction run is active');
        }
        for (const planned of plan.indexes) {
            const before = await inspect(planned.name);
            sameDefinition(before, planned);
            if (mode === 'apply' && report.indexes.some(row => row.name === planned.name)) continue;
            const item = { name: planned.name, table: before.table_name, before_bytes: Number(before.bytes) };
            if (mode === 'apply') {
                await capacity(Number(before.bytes));
                for (let attempt = 0; attempt < 4 && !capacityLock; attempt++) {
                    if (attempt) await new Promise(resolve => setTimeout(resolve, 1000));
                    capacityLock = (await db.query(`SELECT pg_try_advisory_lock(${key('veo-heavy-background-capacity')}) held`)).rows[0].held;
                }
                assert(capacityLock, 'Background maintenance capacity is busy');
                const originalOids = (await db.query('SELECT indexrelid oid FROM pg_index WHERE indrelid=$1', [before.table_oid])).rows.map(row => row.oid);
                const start = Date.now();
                try {
                    await db.query('REINDEX INDEX CONCURRENTLY public.' + sqlIdentifier(planned.name));
                } catch (error) {
                    await cleanupInterrupted({ ...before, name: planned.name }, originalOids);
                    throw error;
                } finally {
                    await db.query(`SELECT pg_advisory_unlock(${key('veo-heavy-background-capacity')})`);
                    capacityLock = false;
                }
                item.ms = Date.now() - start;
            }
            const after = await inspect(planned.name);
            sameDefinition(after, planned);
            item.after_bytes = Number(after.bytes);
            item.reclaimed_bytes = mode === 'verify'
                ? completed.indexes.find(row => row.name === planned.name).reclaimed_bytes
                : item.before_bytes - item.after_bytes;
            item.definition_and_heap_preserved = true;
            report.indexes.push(item);save();console.log(JSON.stringify(item));
        }
        const afterPhotos = await photoSnapshot(), byId = new Map(afterPhotos.map(row => [row.id, row]));
        const retained = photos.filter(row => byId.has(row.id));
        for (const row of retained) assert.deepEqual(byId.get(row.id), row, 'A retained photo version changed during maintenance');
        report.photo_objects_checked = retained.length;
        report.photo_objects_removed_by_existing_policy = photos.length - retained.length;
        report.retained_photo_versions_unchanged = true;
        report.index_bytes_reclaimed = report.indexes.reduce((sum, row) => sum + row.reclaimed_bytes, 0);
    }
    report.invalid_indexes = await invalidIndexes();assert.deepEqual(report.invalid_indexes, []);
    report.database_after = Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes);
    report.passed = true;
} catch (error) {
    report.passed = false;report.error = error.message;report.code = error.code;process.exitCode = 1;
} finally {
    if (capacityLock) await db.query(`SELECT pg_advisory_unlock(${key('veo-heavy-background-capacity')})`).catch(() => {});
    if (maintenanceLock) await db.query(`SELECT pg_advisory_unlock(${key('veo-lossless-index-compaction')})`).catch(() => {});
    if (mode !== 'plan') report.index_bytes_reclaimed = report.indexes.reduce((sum, row) => sum + (row.reclaimed_bytes || 0), 0);
    try { report.database_after = Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes); }
    catch { /* Retain completed index measurements if the connection failed. */ }
    await db.end().catch(() => {});report.finished_at = new Date().toISOString();save();
    console.log(JSON.stringify({ mode, passed: report.passed, planned_indexes: report.indexes.length,
        estimated_savings_bytes: report.estimated_savings_bytes, reclaimed_bytes: report.index_bytes_reclaimed,
        database_before: report.database_before, database_after: report.database_after, error: report.error, code: report.code }));
}
