// One online build, then retire only the two fully covered ordinary indexes.
// No business DML, table rewrite, data retention change or backend termination.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials, digest } from './lib/database-migration-safety.mjs';
import { archiveCapacityAvailable } from './lib/event-archive-local.mjs';

const mode = process.argv[2]; assert(['plan', 'apply', 'verify'].includes(mode), 'Choose plan, apply or verify');
const directory = '.vercel/storage-options-20261202', file = 'supabase/migrations/202612020003_veo_shared_contact_covering_index.sql';
fs.mkdirSync(directory, { recursive: true });
const originalSql = fs.readFileSync(file, 'utf8'), sha = digest(originalSql);
const sql = originalSql.replace(/\r\n?/g, '\n').replace(/^\s*(BEGIN|COMMIT);\s*$/gm, '');
const guard = sql.split('-- COVERAGE GUARD START')[1].split('-- COVERAGE GUARD END')[0];
const create = 'CREATE INDEX CONCURRENTLY veo_contacts_shared_covering ON public.contacts(page_id,id) INCLUDE(name,psid,pipeline_stage,pipeline_stage_updated_at,first_interaction_at,last_interaction_at,last_inbound_at)';
const oldNames = ['veo_calendar_contact_base', 'idx_contacts_conversion_report'], newName = 'veo_contacts_shared_covering';
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
assert(env.DATABASE_POOLER_URL_5432, 'Verified session pooler required');
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-shared-covering-index', connectionTimeoutMillis: 8000, query_timeout: 65000 });
db.on('error', () => {});
const report = { at: new Date().toISOString(), mode, project, migration_sha256: sha,
    business_rows_changed: 0, table_rewrites: 0, removed: [], vercel_invocations: 0 };
let schemaLock = false, capacityLock = false, buildAttempted = false;
async function indexes() {
    return (await db.query(`SELECT c.relname name,c.oid,pg_relation_size(c.oid)::int bytes,pg_get_indexdef(c.oid) definition,
        x.indisvalid valid,x.indisready ready,x.indislive live,x.indisunique unique_key,x.indisprimary primary_key,
        x.indisreplident replica_identity,x.indrelid table_oid,
        (SELECT count(*)::int FROM pg_constraint WHERE conindid=c.oid) constraints
        FROM pg_index x JOIN pg_class c ON c.oid=x.indexrelid WHERE c.oid IN
        (to_regclass('public.veo_calendar_contact_base'),to_regclass('public.idx_contacts_conversion_report'),to_regclass('public.veo_contacts_shared_covering')) ORDER BY c.relname`)).rows;
}
async function invariants() {
    return (await db.query(`SELECT c.oid,c.relfilenode,c.relowner,c.relacl::text,c.relrowsecurity,c.relforcerowsecurity,
        (SELECT jsonb_agg(pg_get_constraintdef(oid) ORDER BY conname) FROM pg_constraint WHERE conrelid=c.oid) constraints,
        (SELECT jsonb_agg(pg_get_triggerdef(oid) ORDER BY tgname) FROM pg_trigger WHERE tgrelid=c.oid) triggers,
        (SELECT jsonb_agg(to_jsonb(p) ORDER BY policyname) FROM pg_policies p WHERE schemaname='public' AND tablename='contacts') policies
        FROM pg_class c WHERE c.oid='public.contacts'::regclass`)).rows[0];
}
async function capacity(extra = 0) {
    const h = (await db.query('SELECT veo_storage_status() h')).rows[0].h; report.last_health = h;
    assert(archiveCapacityAvailable(h), 'DEFER: database headroom required');
    assert(h.disk_available_bytes > 544 * 1048576 + 2 * extra, 'DEFER: index overlap needs more disk reserve');
    const response = await fetch(env.NEXT_PUBLIC_SUPABASE_URL + '/customer/v1/privileged/metrics', {
        headers: { Authorization: 'Basic ' + Buffer.from('service_role:' + env.SUPABASE_SERVICE_ROLE_KEY).toString('base64') },
        signal: AbortSignal.timeout(8000), cache: 'no-store' });
    assert(response.ok, 'DEFER: current host metrics unavailable');
    const source = await response.text(); assert(source.length < 5000000, 'Unexpected resource response');
    const metrics = {};
    for (const line of source.split('\n')) {
        const m = /^(node_time_seconds|node_load1|node_memory_MemAvailable_bytes|node_memory_SwapFree_bytes)(?:\{[^}]*\})?\s+([\d.eE+-]+)/.exec(line);
        if (m) metrics[m[1]] = Number(m[2]);
    }
    report.live_resources = metrics;
    const age = Date.now() / 1000 - metrics.node_time_seconds;
    assert(age >= -10 && age <= 90 && metrics.node_load1 <= h.resources.cpu_count
        && metrics.node_memory_MemAvailable_bytes >= 96 * 1048576 && metrics.node_memory_SwapFree_bytes > 128 * 1048576,
    'DEFER: current memory/CPU headroom required');
}
function nodes(plan) { return [plan, ...(plan.Plans || []).flatMap(nodes)]; }
async function canaries(combined = false) {
    const pages = (await db.query(`SELECT p.id FROM pages p WHERE EXISTS(SELECT 1 FROM contacts c WHERE c.page_id=p.id) ORDER BY p.id LIMIT 2`)).rows;
    const fields = combined ? ['id,name,psid,pipeline_stage,pipeline_stage_updated_at,first_interaction_at,last_interaction_at,last_inbound_at']
        : ['id,name,psid,pipeline_stage,pipeline_stage_updated_at,first_interaction_at', 'id,first_interaction_at,last_interaction_at,last_inbound_at,pipeline_stage'];
    const result = [];
    for (let page = 0; page < pages.length; page++) for (let kind = 0; kind < fields.length; kind++) {
        const query = 'SELECT ' + fields[kind] + ' FROM public.contacts WHERE page_id=$1 ORDER BY id LIMIT 250';
        const rows = (await db.query(query, [pages[page].id])).rows;
        const plan = (await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + query, [pages[page].id])).rows[0]['QUERY PLAN'][0];
        const scan = nodes(plan.Plan);
        assert(!scan.some(n => n['Node Type'] === 'Seq Scan'), 'Canary requires a full contact scan');
        assert(plan['Execution Time'] < 1000, 'Canary exceeded its execution budget');
        if (combined) assert(scan.some(n => n['Index Name'] === newName && n['Node Type'] === 'Index Only Scan'), 'Combined index is not serving covering reads');
        result.push({ page_sample: page, kind, rows: rows.length, sha256: digest(JSON.stringify(rows)),
            execution_ms: plan['Execution Time'], nodes: scan.map(n => ({ type: n['Node Type'], index: n['Index Name'],
                heap_fetches: n['Heap Fetches'], blocks: (n['Shared Hit Blocks'] || 0) + (n['Shared Read Blocks'] || 0) })) });
    }
    return result;
}
async function guarded() {
    await db.query('BEGIN'); try { await db.query(guard); } finally { await db.query('ROLLBACK'); }
}
try {
    await db.connect();
    await db.query("SET statement_timeout='60s';SET lock_timeout='500ms';SET maintenance_work_mem='4MB';SET work_mem='2MB';SET max_parallel_workers_per_gather=0;SET max_parallel_maintenance_workers=0;SET jit=off");
    report.before = await indexes(); report.invariants_before = await invariants(); await guarded();
    report.database_before = Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes);
    const local = JSON.parse(fs.readFileSync(directory + '/shared-index-local.json', 'utf8'));
    assert(local.passed && local.migration_sha256 === sha && local.saved_index_bytes > 0, 'Matching successful local correctness/size trial required');
    report.canaries_before = await canaries();
    if (mode === 'plan') {
        assert(report.before.filter(i => oldNames.includes(i.name)).length === 2, 'Both source indexes required for a new plan');
        report.original_index_bytes = report.before.filter(i => oldNames.includes(i.name)).reduce((sum, i) => sum + i.bytes, 0);
        await capacity(report.original_index_bytes);
    } else if (mode === 'apply') {
        assert.equal(Number(fs.readFileSync(directory + '/regression-exit-code.txt', 'utf8').trim()), 0, 'Successful deployment regression gate required');
        const plan = JSON.parse(fs.readFileSync(directory + '/shared-index-plan.json', 'utf8'));
        assert(plan.passed && plan.project === project && plan.migration_sha256 === sha && Date.now() - Date.parse(plan.at) < 3600000, 'Recent matching online plan required');
        assert.deepEqual(report.invariants_before, plan.invariants_before, 'Contacts schema changed since planning');
        report.plan_at = plan.at; report.original_index_bytes = plan.original_index_bytes;
        await capacity(plan.original_index_bytes);
        schemaLock = (await db.query("SELECT pg_try_advisory_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held;
        assert(schemaLock, 'DEFER: schema maintenance busy');
        capacityLock = (await db.query("SELECT pg_try_advisory_lock(hashtextextended('veo-heavy-background-capacity',0)) held")).rows[0].held;
        assert(capacityLock, 'DEFER: background maintenance busy');
        assert.equal((await db.query('SELECT 1 FROM pg_stat_progress_create_index')).rowCount, 0, 'Another index build is active');
        assert.equal((await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND xact_start<clock_timestamp()-interval '15 seconds' LIMIT 1")).rowCount, 0, 'DEFER: an older transaction may delay online maintenance');
        if (!report.before.some(i => i.name === newName)) {
            buildAttempted = true; console.log(JSON.stringify({ stage: 'online-index-build' }));
            await db.query(create);
        }
        await guarded();
        report.candidate = (await indexes()).find(i => i.name === newName);
        assert(report.candidate?.valid && report.candidate.ready && report.candidate.live, 'Combined index is unavailable');
        assert(report.candidate.bytes + 524288 < plan.original_index_bytes, 'Measured replacement saving is insufficient');
        report.candidate_canaries = await canaries(true);
        await capacity(plan.original_index_bytes);
        for (const name of oldNames) {
            await guarded();
            await db.query('DROP INDEX CONCURRENTLY IF EXISTS public.' + name);
            report.removed.push(name);
        }
        await db.query('BEGIN');
        try {
            await db.query(sql);
            await db.query(`INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)
                ON CONFLICT(filename) DO NOTHING`, [file.split('/').at(-1), sha, project]);
            await db.query('COMMIT');
        } catch (error) { await db.query('ROLLBACK'); throw error; }
        report.applied = true;
    } else {
        const applied = JSON.parse(fs.readFileSync(directory + '/shared-index-apply.json', 'utf8'));
        assert(applied.passed && applied.applied && applied.migration_sha256 === sha, 'Successful application receipt required');
        report.original_index_bytes = applied.original_index_bytes;
        assert.deepEqual(report.invariants_before, applied.invariants_before, 'Contacts definitions changed');
    }
    report.after = await indexes(); report.invariants_after = await invariants();
    assert.deepEqual(report.invariants_after, report.invariants_before, 'Table file, constraints, permissions or triggers changed');
    report.canaries_after = await canaries();
    if (mode !== 'plan') {
        assert.deepEqual(report.after.map(i => i.name), [newName], 'Retired indexes remain');
        report.index_bytes_reclaimed = report.original_index_bytes - report.after[0].bytes;
        report.canary_rows_unchanged = report.canaries_before.every((c, i) => c.sha256 === report.canaries_after[i].sha256);
    }
    report.database_after = Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes);
    report.passed = true;
} catch (error) {
    report.passed = false; report.deferred = error.message.startsWith('DEFER:'); report.error = error.message; report.code = error.code;
    process.exitCode = 1;
    if (buildAttempted && !report.removed.length) {
        try {
            const current = await indexes(), scratch = current.find(i => i.name === newName);
            const canonical = definition => definition.replace(/\bCONCURRENTLY\b|\bUSING\s+btree\b/g, '').replace(/\s+/g, '');
            if (scratch && !scratch.unique_key && !scratch.primary_key && !scratch.replica_identity && !scratch.constraints
                && oldNames.every(name => current.some(i => i.name === name && i.valid))
                && canonical(scratch.definition) === canonical(create)) {
                await db.query('DROP INDEX CONCURRENTLY public.' + newName); report.unused_build_removed = true;
            }
        } catch { report.cleanup_needs_review = true; }
    }
} finally {
    if (capacityLock) await db.query("SELECT pg_advisory_unlock(hashtextextended('veo-heavy-background-capacity',0))").catch(() => {});
    if (schemaLock) await db.query("SELECT pg_advisory_unlock(hashtext('veobot_project_schema_install'))").catch(() => {});
    await db.end().catch(() => {}); report.finished_at = new Date().toISOString();
    const destination = directory + '/shared-index-' + mode + (report.passed ? '' : '-attempt') + '.json';
    fs.writeFileSync(destination, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ mode, passed: report.passed, applied: report.applied, deferred: report.deferred,
        index_bytes_reclaimed: report.index_bytes_reclaimed, database_after: report.database_after, error: report.error, code: report.code, receipt: destination }));
}
