import fs from 'node:fs';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { digest } from './lib/database-migration-safety.mjs';

const file = 'supabase/migrations/202612020005_veo_fuller_event_archives.sql', migration = fs.readFileSync(file, 'utf8');
const original = fs.readFileSync('supabase/migrations/202612020002_veo_completed_event_archives.sql', 'utf8').replace(/\r\n/g, '\n')
    .match(/CREATE FUNCTION public\.veo_event_archive_next\(p_token uuid\) RETURNS jsonb[\s\S]*?END \$\$;/)[0];
const db = await PGlite.create();
const report = { at: new Date().toISOString(), migration_sha256: digest(migration), production_connections: 0, checks: [] };
const page = i => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
try {
    await db.exec(`CREATE SCHEMA app_private;CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE app_private.veo_event_archive_control(singleton boolean PRIMARY KEY,heap_file oid,heap_block bigint);
        INSERT INTO app_private.veo_event_archive_control VALUES(true,NULL,0);
        CREATE TABLE app_private.veo_event_archives(state text,archive_number integer);
        CREATE TABLE pages(id uuid PRIMARY KEY,veo_tenant_id uuid);
        CREATE TABLE conversation_export_jobs(page_id uuid,status text);
        CREATE TABLE veo_event_inbox(event_key text PRIMARY KEY,page_id uuid,occurred_at timestamptz,payload jsonb,status text,
            attempts int,lease_until timestamptz,last_error text,next_attempt_at timestamptz,received_at timestamptz,conversation_key text);
        CREATE FUNCTION app_private.veo_archive_worker(uuid) RETURNS void LANGUAGE sql AS $$SELECT$$;
        CREATE FUNCTION app_private.veo_archive_capacity() RETURNS void LANGUAGE sql AS $$SELECT$$;
        INSERT INTO pages SELECT ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,
            CASE WHEN i=5 THEN NULL ELSE '00000000-0000-4000-9000-000000000001'::uuid END FROM generate_series(1,5)i;
        INSERT INTO conversation_export_jobs VALUES('${page(4)}','failed');
        SET timezone='UTC';SET datestyle='ISO,YMD';SET jit=off;SET work_mem='1MB';`);
    await db.exec(original);
    // Mix an early singleton with a much fuller Page. Keep recent, pending,
    // export-blocked, unknown-tenant and oversize records in the same window.
    for (const [id, count, state, payload, error, days] of [
        [1, 1, 'done', '{}', null, 8], [2, 300, 'done', '{}', null, 8], [3, 30, 'done', '{}', null, 8],
        [4, 10, 'done', '{}', null, 8], [5, 10, 'done', '{}', null, 8], [2, 10, 'queued', '{}', null, 8],
        [2, 10, 'done', '{"retained":true}', null, 8], [2, 10, 'done', '{}', 'keep error', 8],
        [2, 10, 'done', '{}', null, 1]]) {
        for (let n = 0; n < count; n++) await db.query(`INSERT INTO veo_event_inbox VALUES($1,$2,now(),$3,$4,1,NULL,$5,now(),now()-$6::int*interval '1 day',NULL)`,
            [id + ':' + state + ':' + payload + ':' + error + ':' + days + ':' + n, page(id), payload, state, error, days]);
    }
    const beforeRows = (await db.query('SELECT row_to_json(i)::text line FROM veo_event_inbox i ORDER BY event_key')).rows;
    const before = (await db.query('SELECT veo_event_archive_next(gen_random_uuid()) result')).rows[0].result;
    report.original_rows = before.rows.length;
    const firstPage = JSON.parse(before.rows[0].record_text).page_id;
    report.original_first_file_rows = before.rows.filter(row => JSON.parse(row.record_text).page_id === firstPage).length;
    assert.equal(report.original_first_file_rows, 1);
    await db.exec(migration); await db.exec(migration);
    const after = (await db.query('SELECT veo_event_archive_next(gen_random_uuid()) result')).rows[0].result;
    assert.equal(after.kind, 'rows'); assert.equal(after.rows.length, 250);
    for (const row of after.rows) {
        const item = JSON.parse(row.record_text);
        assert.equal(item.page_id, page(2)); assert.equal(item.status, 'done'); assert.deepEqual(item.payload, {});
        assert.equal(item.last_error, null); assert(Date.now() - Date.parse(item.received_at) > 7 * 86400000);
        assert(beforeRows.some(r => r.line === row.record_text));
    }
    assert.deepEqual((await db.query('SELECT row_to_json(i)::text line FROM veo_event_inbox i ORDER BY event_key')).rows, beforeRows);
    report.fuller_page_rows = after.rows.length;
    report.checks.push('fullest Page selected within 64-block window', '250-row output limit', 'all retained columns serialized identically',
        'pending/recent/payload/error/export/unknown-tenant records excluded', 'no source row changed', 'patch is idempotent');
    await db.query('DELETE FROM veo_event_inbox WHERE event_key=ANY($1::text[])', [after.rows.map(row => JSON.parse(row.record_text).event_key)]);
    const next = (await db.query('SELECT veo_event_archive_next(gen_random_uuid()) result')).rows[0].result;
    assert.equal(next.rows.length, 50); assert.equal(JSON.parse(next.rows[0].record_text).page_id, page(2));
    await db.query('DELETE FROM veo_event_inbox WHERE event_key=ANY($1::text[])', [next.rows.map(row => JSON.parse(row.record_text).event_key)]);
    const rest = (await db.query('SELECT veo_event_archive_next(gen_random_uuid()) result')).rows[0].result;
    assert.equal(rest.rows.length, 30); assert.equal(JSON.parse(rest.rows[0].record_text).page_id, page(3));
    report.checks.push('unselected Pages remain available on subsequent calls');
    report.passed = true;
} catch (error) { report.passed = false; report.error = error.message; process.exitCode = 1; }
finally {
    await db.close(); fs.mkdirSync('.vercel/storage-options-20261202', { recursive: true });
    fs.writeFileSync('.vercel/storage-options-20261202/fuller-archives-local.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
