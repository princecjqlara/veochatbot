import fs from 'node:fs';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { digest } from './lib/database-migration-safety.mjs';

const file = 'supabase/migrations/202612020003_veo_shared_contact_covering_index.sql';
const sql = fs.readFileSync(file, 'utf8');
const report = { at: new Date().toISOString(), migration_sha256: digest(sql), production_connections: 0, checks: [] };
const db = await PGlite.create();
const queries = [
    'SELECT id,name,psid,pipeline_stage,pipeline_stage_updated_at,first_interaction_at FROM contacts WHERE page_id=$1 ORDER BY id LIMIT 1000',
    'SELECT id,first_interaction_at,last_interaction_at,last_inbound_at,pipeline_stage FROM contacts WHERE page_id=$1 ORDER BY id LIMIT 1000',
];
const page = '00000000-0000-4000-8000-000000000001';
function nodes(plan) { return [plan, ...(plan.Plans || []).flatMap(nodes)]; }
async function canaries() {
    const result = [];
    for (const query of queries) {
        const rows = (await db.query(query, [page])).rows;
        const plan = (await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + query, [page])).rows[0]['QUERY PLAN'][0];
        result.push({ rows: rows.length, hash: digest(JSON.stringify(rows)), execution_ms: plan['Execution Time'],
            nodes: nodes(plan.Plan).map(n => ({ type: n['Node Type'], index: n['Index Name'], heap_fetches: n['Heap Fetches'],
                blocks: (n['Shared Hit Blocks'] || 0) + (n['Shared Read Blocks'] || 0) })) });
    }
    return result;
}
try {
    await db.exec(`CREATE SCHEMA app_private;CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE contacts(id uuid PRIMARY KEY,page_id uuid NOT NULL,name text,psid text,pipeline_stage text,
        pipeline_stage_updated_at timestamptz,first_interaction_at timestamptz,last_interaction_at timestamptz,last_inbound_at timestamptz,
        retained_payload jsonb,UNIQUE(page_id,psid));
        CREATE INDEX veo_calendar_contact_base ON contacts(page_id,id) INCLUDE(name,psid,pipeline_stage,pipeline_stage_updated_at,first_interaction_at);
        CREATE INDEX idx_contacts_conversion_report ON contacts(page_id,id) INCLUDE(first_interaction_at,last_interaction_at,last_inbound_at,pipeline_stage);
        SET jit=off;SET maintenance_work_mem='4MB';SET work_mem='2MB';SET max_parallel_workers_per_gather=0;
        INSERT INTO contacts SELECT md5('contact-'||i)::uuid,
        ('00000000-0000-4000-8000-'||lpad((1+i%8)::text,12,'0'))::uuid,'Synthetic Client Name '||i,
        (1000000000000000::bigint+i)::text,CASE WHEN i%3=0 THEN 'converted' ELSE 'new' END,
        '2026-11-01'::timestamptz+i*interval '1 minute','2026-10-01'::timestamptz+i*interval '1 minute',
        '2026-11-01'::timestamptz+i*interval '2 minutes',CASE WHEN i%7=0 THEN NULL ELSE '2026-11-01'::timestamptz+i*interval '2 minutes' END,
        jsonb_build_object('original','Unchanged contact fields','number',i) FROM generate_series(1,67000) i;
        ANALYZE contacts;`);
    await db.exec('VACUUM contacts');
    const size = async names => (await db.query('SELECT sum(pg_relation_size(oid))::int bytes FROM pg_class WHERE relname=ANY($1::text[])', [names])).rows[0].bytes;
    const snapshot = async () => (await db.query("SELECT count(*)::int rows,md5(string_agg(row_to_json(t)::text,E'\n' ORDER BY id)) hash FROM contacts t")).rows[0];
    report.before = await snapshot(); report.before_index_bytes = await size(['veo_calendar_contact_base', 'idx_contacts_conversion_report']);
    report.before_queries = await canaries();
    await db.exec(sql);
    report.after = await snapshot(); report.after_index_bytes = await size(['veo_contacts_shared_covering']);
    report.after_queries = await canaries();
    assert.deepEqual(report.after, report.before, 'A contact value changed');
    assert.deepEqual(report.after_queries.map(r => [r.rows, r.hash]), report.before_queries.map(r => [r.rows, r.hash]));
    assert(report.after_index_bytes < report.before_index_bytes, 'Combined index does not save storage');
    for (const q of report.after_queries) {
        assert(q.nodes.some(n => n.type === 'Index Only Scan' && n.index === 'veo_contacts_shared_covering'), 'Covering read was lost');
        assert(!q.nodes.some(n => n.type === 'Seq Scan'), 'Read regressed to a full table scan');
    }
    report.checks.push('67000 complete rows unchanged', 'calendar and conversion rows unchanged', 'both reads retain index-only scans');
    await db.exec(sql); report.checks.push('migration is idempotent');
    await db.exec('BEGIN;CREATE INDEX idx_contacts_conversion_report ON contacts(id,page_id) INCLUDE(first_interaction_at,last_interaction_at,last_inbound_at,pipeline_stage)');
    await assert.rejects(db.exec(sql), /differs from the verified definition/); await db.exec('ROLLBACK');
    report.checks.push('different search keys are refused');
    await db.exec('BEGIN;ALTER TABLE contacts ADD CONSTRAINT idx_contacts_conversion_report UNIQUE(page_id,id)');
    await assert.rejects(db.exec(sql), /differs from the verified definition/); await db.exec('ROLLBACK');
    report.checks.push('constraint-backed index is refused');
    report.saved_index_bytes = report.before_index_bytes - report.after_index_bytes;
    report.passed = true;
} catch (error) { report.passed = false; report.error = error.message; process.exitCode = 1; }
finally {
    await db.close(); fs.mkdirSync('.vercel/storage-options-20261202', { recursive: true });
    fs.writeFileSync('.vercel/storage-options-20261202/shared-index-local.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
