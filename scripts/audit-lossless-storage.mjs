// Read-only catalog inspection plus small, plan-checked heap samples. Reports
// contain aggregate sizes only; exact identities stay in process memory.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';
import { archiveCapacityAvailable } from './lib/event-archive-local.mjs';
import { encodeEventKey, decodeEventKey } from '../src/lib/veo-event-archive-codec.mjs';

assert(process.argv.length === 3 && process.argv[2] === '--inspect', 'Usage: node scripts/audit-lossless-storage.mjs --inspect');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-bounded-lossless-audit', connectionTimeoutMillis: 8000, query_timeout: 3500 });
db.on('error', () => {});
const report = { at: new Date().toISOString(), project, read_only: true, business_rows_changed: 0,
    vercel_invocations: 0, storage_requests: 0, samples: {}, queries: [] };
const deadline = Date.now() + 25000;
async function query(name, sql, values = []) {
    assert(Date.now() < deadline, 'Audit deadline reached');
    const start = performance.now();
    await db.query('BEGIN READ ONLY');
    try {
        const result = await db.query(sql, values);
        await db.query('COMMIT');
        report.queries.push({ name, ms: +(performance.now() - start).toFixed(2) });
        return result.rows;
    } catch (error) {
        await db.query('ROLLBACK');
        report.queries.push({ name, code: error.code || error.name });
        throw error;
    }
}
function nodeTypes(plan) { return [plan['Node Type'], ...(plan.Plans || []).flatMap(nodeTypes)]; }
async function sample(table, projection, schema = 'public', label = table) {
    const relation = report.relations.find(row => row.relname === table);
    const blocks = Number(relation.heap_blocks), ranges = [], rows = [];
    for (const start of new Set([0, .25, .5, .75].map(fraction => Math.floor(blocks * fraction)))) {
        const health = (await query('sample_capacity', 'SELECT public.veo_storage_status() AS health'))[0].health;
        if (!archiveCapacityAvailable(health)) { report.samples_deferred = true; break; }
        const end = Math.min(start + 8, blocks), parameters = ['(' + start + ',0)', '(' + end + ',0)'];
        assert(['public.veo_event_inbox', 'public.veo_calendar_messages', 'app_private.veo_calendar_messages_compact'].includes(schema + '.' + table));
        const sql = 'SELECT ' + projection + ' FROM ' + schema + '.' + table + ' t WHERE ctid >= $1::tid AND ctid < $2::tid LIMIT 500';
        const plan = (await query('sample_plan_' + table, 'EXPLAIN (FORMAT JSON) ' + sql, parameters))[0]['QUERY PLAN'][0].Plan;
        const nodes = nodeTypes(plan);
        assert(nodes.every(type => ['Limit', 'Tid Range Scan'].includes(type)) && nodes.includes('Tid Range Scan'),
            'Sample requires a bounded heap-range plan without a full scan, join or spill');
        const batch = await query('sample_' + table, sql, parameters);
        ranges.push({ start, end, sampled_rows: batch.length, capped: batch.length === 500 });
        rows.push(...batch);
    }
    report.samples[label] = { relation: schema + '.' + table, ranges, sampled_rows: rows.length, sampled_heap_blocks: ranges.reduce((n, r) => n + r.end - r.start, 0) };
    return rows;
}
try {
    await db.connect();
    await db.query("SET statement_timeout='1500ms';SET lock_timeout='250ms';SET work_mem='1MB';SET max_parallel_workers_per_gather=0;SET jit=off");
    report.health = (await query('health', 'SELECT public.veo_storage_status() health'))[0].health;
    report.database_bytes = (await query('database_size', 'SELECT pg_database_size(current_database())::text bytes'))[0].bytes;
    report.control = (await query('archive_control', 'SELECT enabled,archived_rows,last_commit_at,lease_until,next_run_at,heap_block FROM app_private.veo_event_archive_control'))[0];
    report.archive_summary = await query('archive_summary', `SELECT state,count(*)::int files,sum(row_count)::text rows,
        sum(raw_bytes)::text raw_bytes,sum(compressed_bytes)::text compressed_bytes FROM app_private.veo_event_archives GROUP BY state`);
    report.relations = await query('relation_sizes', `SELECT n.nspname,c.relname,c.relkind,pg_total_relation_size(c.oid)::text bytes,
        pg_indexes_size(c.oid)::text index_bytes,c.reltuples::bigint::text estimated_rows,
        ceil(pg_relation_size(c.oid)::numeric/8192)::bigint::text heap_blocks
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE (n.nspname='public' AND c.relname IN('veo_event_inbox','veo_calendar_messages','contacts'))
        OR(n.nspname='app_private' AND c.relname IN('veo_event_archive_keys','veo_event_archives','veo_calendar_messages_compact'))
        ORDER BY pg_total_relation_size(c.oid) DESC`);
    if (archiveCapacityAvailable(report.health)) {
        const events = await sample('veo_event_inbox', `event_key,status='done' AND payload='{}'::jsonb
            AND last_error IS NULL AND lease_until IS NULL AND received_at<clock_timestamp()-interval '7 days' AS eligible,
            pg_column_size(t) AS row_bytes`);
        let encodedBytes = 0, originalBytes = 0;
        for (const row of events) {
            const encoded = encodeEventKey(row.event_key);
            assert.equal(decodeEventKey(encoded), row.event_key);
            originalBytes += Buffer.byteLength(row.event_key); encodedBytes += encoded.length;
        }
        Object.assign(report.samples.veo_event_inbox, { eligible_rows: events.filter(row => row.eligible).length,
            eligibility_excludes_export_and_tenant_checks: true, original_identity_bytes: originalBytes,
            reversible_identity_bytes: encodedBytes, codec_roundtrips_verified: events.length });
        // The compatible public view has no ctid. Inspect its physical compact
        // backing table and decode IDs with the installed lossless reader.
        const compact = report.relations.find(row => row.relname === 'veo_calendar_messages')?.relkind === 'v';
        if (compact) assert(report.relations.some(row => row.relname === 'veo_calendar_messages_compact' && row.relkind === 'r'), 'Compact calendar backing table is unavailable');
        const calendar = compact
            ? await sample('veo_calendar_messages_compact', 'app_private.veo_calendar_unpack_mid(message_id) AS message_id,pg_column_size(t) AS row_bytes', 'app_private', 'veo_calendar_messages')
            : await sample('veo_calendar_messages', 'message_id,pg_column_size(t) AS row_bytes');
        const identities = { original_bytes: 0, reversible_bytes: 0, exact_roundtrips_verified: 0, binary_candidates: 0 };
        for (const row of calendar) {
            const source = '0:messaging:' + row.message_id, encoded = encodeEventKey(source);
            assert.equal(decodeEventKey(encoded), source);
            identities.original_bytes += Buffer.byteLength(row.message_id);
            // One discriminant plus binary message bytes; unknown formats retain
            // their complete text plus a tag. No hashes replace exact identity.
            identities.reversible_bytes += encoded[0] === 0 ? 1 + Buffer.byteLength(row.message_id) : 1 + encoded.length - 10;
            identities.exact_roundtrips_verified++;
            if (encoded[0] !== 0) identities.binary_candidates++;
        }
        report.samples.veo_calendar_messages.identities = identities;
        report.sample_limits = 'Four eight-block windows per table, at most 500 rows each. Block samples are not whole-table counts or net physical savings; event eligibility still requires tenant/export and commit checks.';
    } else report.samples_deferred = true;
    report.passed = true;
} catch (error) {
    report.passed = false;
    report.error_code = error.code || error.name;
    process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    report.finished_at = new Date().toISOString();
    const directory = '.vercel/lossless-next-step'; fs.mkdirSync(directory, { recursive: true });
    const destination = directory + '/audit-' + report.at.replace(/\D/g, '') + '.json';
    fs.writeFileSync(destination, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
