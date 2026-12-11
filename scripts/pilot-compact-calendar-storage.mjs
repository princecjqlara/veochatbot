// Local synthetic architecture trial. No credentials, network or production
// rows are used; full table and index sizes are measured together.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
const db = await PGlite.create();
const report = { at: new Date().toISOString(), production_connections: 0, synthetic_rows: 67000 };
try {
    await db.exec(`SET jit=off;SET work_mem='2MB';SET maintenance_work_mem='4MB';SET max_parallel_workers_per_gather=0;
        CREATE FUNCTION pack_mid(value text) RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT AS $$
        DECLARE b bytea;canonical text;BEGIN
         IF value~'^m_[A-Za-z0-9_-]+$' THEN
          BEGIN
           b:=decode(translate(substr(value,3),'-_','+/')||repeat('=',(4-length(substr(value,3))%4)%4),'base64');
           canonical:=rtrim(replace(translate(encode(b,'base64'),'+/','-_'),E'\\n',''),'=');
           IF 'm_'||canonical=value THEN RETURN decode('01','hex')||b;END IF;
          EXCEPTION WHEN invalid_parameter_value OR invalid_text_representation THEN b:=NULL;END;
         END IF;
         RETURN decode('00','hex')||convert_to(value,'UTF8');
        END $$;
        CREATE FUNCTION unpack_mid(value bytea) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $$
        BEGIN
         IF get_byte(value,0)=0 THEN RETURN convert_from(substring(value FROM 2),'UTF8');END IF;
         IF get_byte(value,0)=1 THEN RETURN 'm_'||rtrim(replace(translate(encode(substring(value FROM 2),'base64'),'+/','-_'),E'\\n',''),'=');END IF;
         RAISE EXCEPTION 'Unknown message codec';
        END $$;
        CREATE TABLE calendar_base(page_id uuid NOT NULL,message_id text NOT NULL,client_psid text NOT NULL,
            direction text NOT NULL,occurred_at timestamptz NOT NULL,source text NOT NULL,PRIMARY KEY(page_id,message_id));
        CREATE TABLE calendar_packed(page_id uuid NOT NULL,message_id bytea NOT NULL,client_psid text NOT NULL,
            direction text NOT NULL,occurred_at timestamptz NOT NULL,source text NOT NULL,PRIMARY KEY(page_id,message_id));
        INSERT INTO calendar_base SELECT md5('page-'||(i%8))::uuid,
            CASE WHEN i%997=0 THEN 'future-message:exact:'||i ELSE
            'm_'||rtrim(replace(translate(encode(sha512(convert_to('message-'||i,'UTF8')),'base64'),'+/','-_'),E'\\n',''),'=') END,
            (2000000000000000::bigint+i%1300)::text,CASE WHEN i%3=0 THEN 'out' ELSE 'in' END,
            '2026-11-01'::timestamptz+i*interval '1 minute',CASE WHEN i%7=0 THEN 'outbound' ELSE 'facebook' END
            FROM generate_series(1,67000) i;
        INSERT INTO calendar_packed SELECT page_id,pack_mid(message_id),client_psid,direction,occurred_at,source FROM calendar_base;
        CREATE INDEX ON calendar_base(page_id,occurred_at);
        CREATE INDEX ON calendar_base(page_id,client_psid,direction,occurred_at);
        CREATE INDEX ON calendar_packed(page_id,occurred_at);
        CREATE INDEX ON calendar_packed(page_id,client_psid,direction,occurred_at);
        ANALYZE calendar_base;ANALYZE calendar_packed;`);
    for (const value of ['m_YWJj', 'm_AB', 'm_AA', 'future-message:😺', '00123', '', 'm_a', 'm_YWJj\n']) {
        assert.equal((await db.query('SELECT unpack_mid(pack_mid($1)) value', [value])).rows[0].value, value);
    }
    const before = (await db.query(`SELECT count(*)::int n,encode(sha256(convert_to(string_agg(to_jsonb(t)::text,E'\n' ORDER BY page_id,message_id),'UTF8')),'hex') sha FROM calendar_base t`)).rows[0];
    const after = (await db.query(`SELECT count(*)::int n,encode(sha256(convert_to(string_agg(to_jsonb(t)::text,E'\n' ORDER BY page_id,message_id),'UTF8')),'hex') sha
        FROM(SELECT page_id,unpack_mid(message_id) message_id,client_psid,direction,occurred_at,source FROM calendar_packed)t`)).rows[0];
    assert.deepEqual(after, before, 'A retained calendar value changed');
    const sizes = await db.query(`SELECT c.relname,pg_table_size(c.oid)::int table_bytes,pg_indexes_size(c.oid)::int index_bytes,
        pg_total_relation_size(c.oid)::int total_bytes FROM pg_class c WHERE relname IN('calendar_base','calendar_packed') ORDER BY relname`);
    report.relations = sizes.rows; report.verified = after;
    report.saving_percent = +(100 * (1 - sizes.rows[1].total_bytes / sizes.rows[0].total_bytes)).toFixed(2);
    const record = (await db.query('SELECT * FROM calendar_base LIMIT 1')).rows[0];
    const checks = [];
    for (const [table, predicate] of [['calendar_base', '$2'], ['calendar_packed', 'pack_mid($2)']]) {
        const plan = (await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT 1 FROM ' + table + ' WHERE page_id=$1 AND message_id=' + predicate,
            [record.page_id, record.message_id])).rows[0]['QUERY PLAN'][0];
        checks.push({ table, execution_ms: plan['Execution Time'], plan: plan.Plan['Node Type'] });
    }
    await assert.rejects(db.query('INSERT INTO calendar_packed SELECT page_id,pack_mid(message_id),client_psid,direction,occurred_at,source FROM calendar_base LIMIT 1'), error => error.code === '23505');
    report.exact_lookup_canaries = checks; report.exact_duplicate_rejected = true; report.passed = true;
} catch (error) { report.passed = false; report.error = error.message; process.exitCode = 1; }
finally {
    await db.close(); fs.mkdirSync('.vercel/storage-options-20261202', { recursive: true });
    fs.writeFileSync('.vercel/storage-options-20261202/calendar-codec-pilot.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
