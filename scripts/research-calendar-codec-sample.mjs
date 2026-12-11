// Bounded read-only codec validation against actual calendar values. Records
// stay in process memory. Only aggregate results are saved.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';
import { archiveCapacityAvailable } from './lib/event-archive-local.mjs';
import { encodeEventKey, decodeEventKey } from '../src/lib/veo-event-archive-codec.mjs';
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), project = 'mjuluaqrvbnycisnarzi';
const db = new pg.Client({ connectionString: assertProjectCredentials(env, project).connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-calendar-codec-readonly', connectionTimeoutMillis: 8000, query_timeout: 2500 });
db.on('error', () => {});
const report = { at: new Date().toISOString(), project, read_only: true, business_rows_changed: 0, raw_records_persisted: 0,
    samples: [], rows: 0, exact_record_roundtrips: 0, canonical_message_ids: 0, canonical_numeric_psids: 0,
    original_message_id_bytes: 0, packed_message_id_bytes: 0, original_psid_bytes: 0, packed_psid_bytes: 0 };
function encodePsid(value) {
    if (value.length >= 9 && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 0xffffffffffffffffn) {
        const bytes = Buffer.alloc(9); bytes[0] = 1; bytes.writeBigUInt64BE(BigInt(value), 1); return bytes;
    }
    return Buffer.concat([Buffer.from([0]), Buffer.from(value, 'utf8')]);
}
const decodePsid = bytes => bytes[0] === 1 ? bytes.readBigUInt64BE(1).toString() : bytes.subarray(1).toString('utf8');
function nodes(plan) { return [plan['Node Type'], ...(plan.Plans || []).flatMap(nodes)]; }
const pages = new Map();
try {
    await db.connect(); await db.query("SET statement_timeout='1500ms';SET lock_timeout='200ms';SET default_transaction_read_only=on;SET work_mem='1MB';SET max_parallel_workers_per_gather=0;SET jit=off");
    const blocks = Number((await db.query("SELECT ceil(pg_relation_size('veo_calendar_messages')::numeric/8192)::int blocks")).rows[0].blocks);
    for (const start of new Set([0, .25, .5, .75].map(n => Math.floor(blocks * n)))) {
        const health = (await db.query('SELECT veo_storage_status() h')).rows[0].h; report.health = health;
        if (!archiveCapacityAvailable(health)) { report.deferred = true; break; }
        const sql = 'SELECT row_to_json(t)::text line FROM public.veo_calendar_messages t WHERE ctid >= $1::tid AND ctid < $2::tid LIMIT 500';
        const values = ['(' + start + ',0)', '(' + Math.min(start + 8, blocks) + ',0)'];
        const plan = (await db.query('EXPLAIN (FORMAT JSON) ' + sql, values)).rows[0]['QUERY PLAN'][0].Plan;
        assert(nodes(plan).every(n => ['Limit', 'Tid Range Scan'].includes(n)) && nodes(plan).includes('Tid Range Scan'), 'Bounded source plan required');
        const rows = (await db.query(sql, values)).rows;
        report.samples.push({ start_block: start, blocks: Math.min(8, blocks - start), rows: rows.length });
        for (const { line } of rows) {
            const original = JSON.parse(line);
            assert.deepEqual(Object.keys(original).sort(), ['page_id', 'message_id', 'client_psid', 'direction', 'occurred_at', 'source'].sort(), 'Calendar shape changed');
            assert(['in', 'out'].includes(original.direction) && ['facebook', 'outbound'].includes(original.source), 'Unexpected source flag');
            if (!pages.has(original.page_id)) pages.set(original.page_id, pages.size + 1);
            const mid = encodeEventKey('0:messaging:' + original.message_id), psid = encodePsid(original.client_psid);
            const compact = { pageRef: pages.get(original.page_id), at: original.occurred_at, mid, psid,
                outbound: original.direction === 'out', manual: original.source === 'outbound' };
            const restored = { page_id: [...pages.entries()].find(([, number]) => number === compact.pageRef)[0],
                message_id: decodeEventKey(compact.mid).slice('0:messaging:'.length), client_psid: decodePsid(compact.psid),
                direction: compact.outbound ? 'out' : 'in', occurred_at: compact.at, source: compact.manual ? 'outbound' : 'facebook' };
            assert.deepEqual(restored, original, 'A retained calendar field changed');
            report.rows++; report.exact_record_roundtrips++;
            if (mid[0] === 1) report.canonical_message_ids++;
            if (psid[0] === 1) report.canonical_numeric_psids++;
            report.original_message_id_bytes += Buffer.byteLength(original.message_id);
            report.packed_message_id_bytes += mid[0] === 1 ? 1 + mid.length - 10 : 1 + Buffer.byteLength(original.message_id);
            report.original_psid_bytes += Buffer.byteLength(original.client_psid); report.packed_psid_bytes += psid.length;
        }
    }
    report.distinct_pages_in_sample = pages.size;
    report.passed = !report.deferred && report.rows > 0;
    report.limit = 'Four eight-block samples; ratios are not full-table counts, index sizes or a production migration result.';
} catch (error) { report.passed = false; report.error_code = error.code || error.name; process.exitCode = 1; }
finally {
    await db.end().catch(() => {}); pages.clear(); report.finished_at = new Date().toISOString();
    fs.mkdirSync('.vercel/reclaim-research-20261202', { recursive: true });
    fs.writeFileSync('.vercel/reclaim-research-20261202/calendar-real-codec.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
