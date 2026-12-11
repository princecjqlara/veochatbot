// Copy-only bounded production reads. Compression experiments run in local
// in-memory PostgreSQL; no source row or production setting is changed.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';
import { archiveCapacityAvailable } from './lib/event-archive-local.mjs';

assert(process.argv[2] === 'run', 'Usage: node scripts/pilot-native-json-storage.mjs run');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8'));
const project = 'mjuluaqrvbnycisnarzi', target = assertProjectCredentials(env, project);
const live = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-json-storage-copy-only', connectionTimeoutMillis: 8000, query_timeout: 3500 });
live.on('error', () => {});
const report = { at: new Date().toISOString(), project, production_rows_changed: 0,
    production_settings_changed: 0, vercel_invocations: 0, samples_persisted: false, tables: [] };
const definitions = {
    veo_audit: {
        columns: 'id bigint PRIMARY KEY,tenant_id uuid,actor_id uuid,action text,entity_id uuid,before_value jsonb,after_value jsonb,reason text,created_at timestamptz',
        json: ['before_value', 'after_value'], key: 'id',
        indexes: ["(entity_id,created_at,id) WHERE action=ANY(ARRAY['client_assignment','claim_client'])",
            "(tenant_id,entity_id,created_at) WHERE action=ANY(ARRAY['client_assignment','claim_client'])",
            "(entity_id,created_at) WHERE action='verified_payment_conversion'",
            "(entity_id,(after_value->>'work_date'),created_at DESC,id DESC) WHERE action='daily_quota_settings'"],
    },
    veo_daily_targets: { columns: 'user_id uuid,work_date date,target integer,basis jsonb,created_at timestamptz,PRIMARY KEY(user_id,work_date)', json: ['basis'], key: 'user_id,work_date', indexes: [] },
    veo_operating_quotas: { columns: 'user_id uuid,work_date date,capacity integer,quota integer,basis jsonb,created_at timestamptz,PRIMARY KEY(user_id,work_date)', json: ['basis'], key: 'user_id,work_date', indexes: [] },
};
const samples = new Map();
let local;
const digest = lines => { const h = createHash('sha256'); for (const line of lines) h.update(line).update('\n'); return h.digest('hex'); };
async function readonly(sql, values = []) {
    await live.query('BEGIN READ ONLY');
    try { const result = await live.query(sql, values); await live.query('COMMIT'); return result.rows; }
    catch (error) { await live.query('ROLLBACK'); throw error; }
}
function nodes(plan) { return [plan['Node Type'], ...(plan.Plans || []).flatMap(nodes)]; }
try {
    await live.connect();
    await live.query("SET statement_timeout='1500ms';SET lock_timeout='250ms';SET work_mem='1MB';SET max_parallel_workers_per_gather=0;SET jit=off;SET timezone='UTC';SET datestyle='ISO,YMD'");
    report.health = (await readonly('SELECT veo_storage_status() h'))[0].h;
    assert(archiveCapacityAvailable(report.health), 'DEFER: healthy source-read capacity required');
    for (const name of Object.keys(definitions)) {
        const { blocks } = (await readonly('SELECT ceil(pg_relation_size($1::regclass)::numeric/8192)::int blocks', ['public.' + name]))[0];
        const windows = [], records = [];
        for (const start of new Set([0, .25, .5, .75].map(n => Math.floor(blocks * n)))) {
            const health = (await readonly('SELECT veo_storage_status() h'))[0].h;
            assert(archiveCapacityAvailable(health), 'DEFER: source-read capacity changed');
            const sql = 'SELECT row_to_json(t)::text line FROM public.' + name + ' t WHERE ctid >= $1::tid AND ctid < $2::tid LIMIT 500';
            const parameters = ['(' + start + ',0)', '(' + Math.min(start + 8, blocks) + ',0)'];
            const plan = (await readonly('EXPLAIN (FORMAT JSON) ' + sql, parameters))[0]['QUERY PLAN'][0].Plan;
            assert(nodes(plan).every(n => ['Limit', 'Tid Range Scan'].includes(n)) && nodes(plan).includes('Tid Range Scan'), 'Unbounded sampling plan rejected');
            const rows = await readonly(sql, parameters);
            records.push(...rows.map(row => row.line)); windows.push({ start, rows: rows.length });
        }
        samples.set(name, records);
        report.tables.push({ name, windows, sampled_rows: records.length, variants: [] });
    }
    await live.end();
    local = await PGlite.create();
    await local.exec("SET work_mem='2MB';SET maintenance_work_mem='4MB';SET jit=off;SET max_parallel_workers_per_gather=0;SET timezone='UTC';SET datestyle='ISO,YMD'");
    report.local_version = (await local.query('SHOW server_version')).rows[0].server_version;
    for (const table of report.tables) {
        const definition = definitions[table.name], records = samples.get(table.name);
        if (!records.length) continue;
        const checksums = [];
        for (const [label, target] of [['default', null], ['main_512', 512], ['main_256', 256], ['extended_512', 512], ['extended_256', 256], ['json_text', null]]) {
            const name = 'trial_' + table.name + '_' + label;
            const columns = label === 'json_text' ? definition.columns.replace(/\bjsonb\b/g, 'json') : definition.columns;
            await local.exec('CREATE TABLE ' + name + '(' + columns + ')' + (target ? ' WITH(toast_tuple_target=' + target + ')' : ''));
            if (label.startsWith('main_')) for (const column of definition.json) await local.exec('ALTER TABLE ' + name + ' ALTER COLUMN ' + column + ' SET STORAGE MAIN');
            for (let i = 0; i < definition.indexes.length; i++) await local.exec('CREATE INDEX ' + name + '_i' + i + ' ON ' + name + definition.indexes[i]);
            const start = performance.now();
            for (let offset = 0; offset < records.length; offset += 100) {
                const batch = '[' + records.slice(offset, offset + 100).join(',') + ']';
                await local.query('INSERT INTO ' + name + ' SELECT * FROM json_populate_recordset(NULL::' + name + ',$1::json)', [batch]);
            }
            const insertMs = performance.now() - start;
            const sizes = (await local.query('SELECT pg_total_relation_size($1::regclass)::int total_bytes,pg_table_size($1::regclass)::int table_bytes,pg_indexes_size($1::regclass)::int index_bytes', [name])).rows[0];
            const restored = (await local.query('SELECT to_jsonb(t)::text line FROM ' + name + ' t ORDER BY ' + definition.key)).rows.map(r => r.line);
            const checksum = digest(restored); checksums.push(checksum);
            table.variants.push({ label, target, ...sizes, insert_ms: +insertMs.toFixed(2), restored_rows: restored.length, restored_sha256: checksum });
        }
        assert(new Set(checksums).size === 1, 'Native compression changed retained values');
        const base = table.variants[0].total_bytes;
        for (const variant of table.variants) variant.saving_percent = +(100 * (1 - variant.total_bytes / base)).toFixed(2);
    }
    report.passed = true;
} catch (error) {
    report.passed = false; report.error_code = error.code || error.name;
    report.deferred = error.message.startsWith('DEFER:');
    process.exitCode = 1;
} finally {
    await live.end().catch(() => {}); await local?.close(); samples.clear();
    report.finished_at = new Date().toISOString();
    const directory = '.vercel/storage-options-20261202'; fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(directory + '/native-json-pilot.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
