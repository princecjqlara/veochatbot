// Read-only aggregate checks after the lossless calendar format migration.
// Customer identifiers, records and credentials are never written to receipts.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';

const directory = '.vercel/calendar-compaction';
const env = parseEnv(fs.readFileSync('.env.local', 'utf8'));
const target = assertProjectCredentials(env, 'mjuluaqrvbnycisnarzi');
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-calendar-final-verification', connectionTimeoutMillis: 8000, query_timeout: 6000 });
db.on('error', () => {});
const report = { at: new Date().toISOString(), project: 'mjuluaqrvbnycisnarzi', business_rows_changed: 0 };
try {
    await db.connect();
    await db.query("SET statement_timeout='5s';SET lock_timeout='250ms';SET work_mem='1MB';SET max_parallel_workers_per_gather=0;SET jit=off;SET default_transaction_read_only=on");
    report.state = (await db.query(`SELECT phase,cutover_at,live_verified_at,retired_at,
        copied_rows,verified_source_rows,verified_target_rows,backup_rows,backup_verified_at
        FROM app_private.veo_calendar_compact_control WHERE singleton`)).rows[0];
    assert.equal(report.state.phase, 'retired');
    assert(report.state.retired_at && report.state.live_verified_at && report.state.backup_verified_at);
    assert.equal((await db.query("SELECT to_regclass('app_private.veo_calendar_messages_rollback') name")).rows[0].name, null);
    const view = (await db.query(`SELECT relkind FROM pg_class WHERE oid='public.veo_calendar_messages'::regclass`)).rows[0];
    assert.equal(view.relkind, 'v');
    report.view_columns = (await db.query(`SELECT attname,format_type(atttypid,atttypmod) type FROM pg_attribute
        WHERE attrelid='public.veo_calendar_messages'::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum`)).rows;
    assert.deepEqual(report.view_columns, [['page_id','uuid'],['message_id','text'],['client_psid','text'],
        ['direction','text'],['occurred_at','timestamp with time zone'],['source','text']].map(([attname,type])=>({attname,type})));
    report.indexes = (await db.query(`SELECT i.indisvalid,i.indisready,i.indisunique,i.indisprimary
        FROM pg_index i WHERE i.indrelid='app_private.veo_calendar_messages_compact'::regclass`)).rows;
    assert.equal(report.indexes.length, 3);
    assert(report.indexes.every(index => index.indisvalid && index.indisready));
    assert.equal(report.indexes.filter(index => index.indisprimary && index.indisunique).length, 1);
    assert.equal((await db.query(`SELECT count(*)::int n FROM pg_trigger
        WHERE tgrelid='app_private.veo_calendar_messages_compact'::regclass AND NOT tgisinternal`)).rows[0].n, 0);
    report.access = (await db.query(`SELECT
        NOT has_table_privilege('anon','public.veo_calendar_messages','SELECT') AS anonymous_denied,
        NOT has_table_privilege('authenticated','public.veo_calendar_messages','SELECT') AS authenticated_denied,
        has_table_privilege('service_role','public.veo_calendar_messages','SELECT') AS server_view_allowed,
        NOT has_table_privilege('service_role','app_private.veo_calendar_messages_compact','SELECT') AS direct_server_denied,
        (SELECT relrowsecurity FROM pg_class WHERE oid='app_private.veo_calendar_messages_compact'::regclass) AS private_rls`)).rows[0];
    assert(Object.values(report.access).every(value => value === true));
    report.functions = (await db.query(`SELECT proname,
        CASE WHEN proname IN('veo_calendar_capture_message','veo_calendar_outbound_inserted')
            THEN position('app_private.veo_calendar_record' IN prosrc)>0
            ELSE position('app_private.veo_calendar_messages_compact' IN prosrc)>0 END AS uses_current_storage
        FROM pg_proc WHERE oid=ANY($1::regprocedure[]) ORDER BY proname`, [[
        'public.veo_calendar_capture_message(uuid,timestamptz,jsonb)', 'public.veo_calendar_outbound_inserted()',
        'public.veo_calendar_inputs(uuid,date,date,date,uuid)',
        'public.veo_employee_profile_before_performance(uuid,uuid,date,date,uuid)']])).rows;
    assert.equal(report.functions.length, 4);
    assert(report.functions.every(fn => fn.uses_current_storage));
    report.retained_rows = Number((await db.query('SELECT count(*)::text n FROM app_private.veo_calendar_messages_compact')).rows[0].n);
    assert(report.retained_rows >= Number(report.state.backup_rows));
    report.size = (await db.query(`SELECT pg_database_size(current_database())::text database_bytes,
        pg_total_relation_size('app_private.veo_calendar_messages_compact')::text calendar_bytes`)).rows[0];
    report.health = (await db.query('SELECT public.veo_storage_status() h')).rows[0].h;
    report.passed = true;
} catch (error) {
    report.passed = false; report.error = error.message; report.code = error.code; process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    report.finished_at = new Date().toISOString();
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(directory + '/final-state.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
