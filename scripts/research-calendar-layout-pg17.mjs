// Purely local PostgreSQL 17 research, synthetic data only. No credentials or
// production connection. Temporary tables are dropped by rollback/disconnect.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import pg from 'pg';

const root = path.resolve('.vercel/physical-reclaim-20261202'), binary = path.join(root, 'tools/pgsql/bin'), data = path.join(root, 'tools/local-data');
const directory = '.vercel/reclaim-research-20261202'; fs.mkdirSync(directory, { recursive: true });
const scopeOnce = process.argv.includes('--scope-once');
const report = { at: new Date().toISOString(), production_connections: 0, synthetic_rows: 100000, scope_resolved_once: scopeOnce, variants: [], checks: [] };
const db = new pg.Client({ host: '127.0.0.1', port: 55439, user: 'postgres', database: 'postgres', connectionTimeoutMillis: 4000, query_timeout: 120000 });
let started = false;
const command = args => new Promise((resolve, reject) => {
    const child = spawn(path.join(binary, 'pg_ctl.exe'), args, { windowsHide: true,
        env: { ...process.env, PATH: binary + ';' + process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
    child.on('error', reject); child.on('exit', code => resolve({ code, output }));
});
const codecs = `
CREATE FUNCTION pg_temp.pack_mid(value text) RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT AS $$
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
CREATE FUNCTION pg_temp.unpack_mid(value bytea) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE result text;BEGIN
 IF octet_length(value)<1 THEN RAISE EXCEPTION 'Empty identity';END IF;
 IF get_byte(value,0)=0 THEN result:=convert_from(substring(value FROM 2),'UTF8');
 ELSIF get_byte(value,0)=1 THEN result:='m_'||rtrim(replace(translate(encode(substring(value FROM 2),'base64'),'+/','-_'),E'\\n',''),'=');
 ELSE RAISE EXCEPTION 'Unknown identity tag';END IF;
 IF pg_temp.pack_mid(result)<>value THEN RAISE EXCEPTION 'Noncanonical identity';END IF;
 RETURN result;
END $$;
CREATE FUNCTION pg_temp.pack_psid(value text) RETURNS bytea LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE n numeric;BEGIN
 IF length(value)>=9 AND value~'^(0|[1-9][0-9]{0,19})$' THEN
  n:=value::numeric;
  IF n<=18446744073709551615 THEN
   RETURN decode('01','hex')||int8send((CASE WHEN n>=9223372036854775808 THEN n-18446744073709551616 ELSE n END)::bigint);
  END IF;
 END IF;
 RETURN decode('00','hex')||convert_to(value,'UTF8');
END $$;
CREATE FUNCTION pg_temp.unpack_psid(value bytea) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE n numeric;result text;BEGIN
 IF octet_length(value)<1 THEN RAISE EXCEPTION 'Empty identity';END IF;
 IF get_byte(value,0)=0 THEN result:=convert_from(substring(value FROM 2),'UTF8');
 ELSIF get_byte(value,0)=1 AND octet_length(value)=9 THEN
  n:=(('x'||encode(substring(value FROM 2),'hex'))::bit(64)::bigint)::numeric;
  IF n<0 THEN n:=n+18446744073709551616;END IF;result:=n::text;
 ELSE RAISE EXCEPTION 'Unknown identity tag';END IF;
 IF pg_temp.pack_psid(result)<>value THEN RAISE EXCEPTION 'Noncanonical identity';END IF;
 RETURN result;
END $$;`;
function nodes(plan) { return [plan, ...(plan.Plans || []).flatMap(nodes)]; }
try {
    assert.equal((await command(['status', '-D', data])).code, 3, 'Local research cluster is already in use');
    const launch = await command(['start', '-D', data, '-l', path.join(root, 'local-server.log'), '-o',
        '-h 127.0.0.1 -p 55439 -c shared_buffers=16MB -c max_connections=15 -c max_wal_senders=0 -c wal_level=minimal', '-w', '-t', '20']);
    assert.equal(launch.code, 0, launch.output); started = true; await db.connect();
    report.postgresql_version = (await db.query('SHOW server_version')).rows[0].server_version;
    assert(report.postgresql_version.startsWith('17.'));
    await db.query("SET jit=off;SET work_mem='4MB';SET maintenance_work_mem='4MB';SET max_parallel_workers_per_gather=0;SET max_parallel_maintenance_workers=0;SET timezone='UTC';SET datestyle='ISO,YMD';BEGIN");
    await db.query(codecs);
    for (const value of ['m_YWJj', 'm_AB', 'm_AA', 'future:😺', 'm_a', '', 'm_YWJj\n']) {
        assert.equal((await db.query('SELECT pg_temp.unpack_mid(pg_temp.pack_mid($1)) value', [value])).rows[0].value, value);
    }
    for (const value of ['0', '1', '', '000123456789', '-1', '1.0', '123456789', '9223372036854775808',
        '18446744073709551615', '18446744073709551616', 'future:😺']) {
        assert.equal((await db.query('SELECT pg_temp.unpack_psid(pg_temp.pack_psid($1)) value', [value])).rows[0].value, value);
    }
    report.checks.push('exact message and PSID roundtrips including noncanonical, leading-zero, unsigned-boundary and Unicode values');
    await db.query(`CREATE TEMP TABLE calendar_base(page_id uuid NOT NULL,message_id text NOT NULL,client_psid text NOT NULL,
        direction text NOT NULL CHECK(direction IN('in','out')),occurred_at timestamptz NOT NULL,
        source text NOT NULL CHECK(source IN('facebook','outbound')),PRIMARY KEY(page_id,message_id));
        INSERT INTO calendar_base SELECT md5('page-'||(((i-1)/3)%14))::uuid,
        CASE WHEN i%997=0 THEN 'future-message:exact:'||i ELSE
        'm_'||rtrim(replace(translate(encode(sha512(convert_to('message-'||i,'UTF8')),'base64'),'+/','-_'),E'\\n',''),'=') END,
        CASE WHEN i%991=0 THEN '00'||(2000000000000000::bigint+((i-1)/3)%1300)::text ELSE (2000000000000000::bigint+((i-1)/3)%1300)::text END,
        CASE WHEN i%3=0 THEN 'out' ELSE 'in' END,'2026-11-01'::timestamptz+i*interval '1 minute',
        CASE WHEN i%7=0 THEN 'outbound' ELSE 'facebook' END FROM generate_series(1,100000)i;
        CREATE INDEX ON calendar_base(page_id,occurred_at);
        CREATE INDEX ON calendar_base(page_id,client_psid,direction,occurred_at);
        CREATE TEMP TABLE page_dictionary(page_ref integer PRIMARY KEY,page_id uuid NOT NULL UNIQUE);
        INSERT INTO page_dictionary SELECT row_number() OVER(ORDER BY page_id)::int,page_id FROM calendar_base GROUP BY page_id;`);
    const hash = async query => (await db.query(`SELECT count(*)::int rows,encode(sha256(convert_to(string_agg(to_jsonb(t)::text,E'\n' ORDER BY page_id,message_id),'UTF8')),'hex') sha256 FROM(${query})t`)).rows[0];
    const baselineHash = await hash('SELECT * FROM calendar_base');
    const record = (await db.query('SELECT * FROM calendar_base LIMIT 1')).rows[0];
    const scopedPages = (await db.query('SELECT DISTINCT page_id FROM calendar_base ORDER BY page_id LIMIT 2')).rows.map(row => row.page_id);
    const variants = [
        { name: 'calendar_base', read: 'SELECT * FROM calendar_base', query: 'SELECT 1 FROM calendar_base WHERE page_id=$1 AND message_id=$2', created: true },
        { name: 'calendar_mid', columns: 'page_id uuid NOT NULL,message_id bytea NOT NULL,client_psid text NOT NULL,direction text NOT NULL,occurred_at timestamptz NOT NULL,source text NOT NULL',
            insert: 'SELECT page_id,pg_temp.pack_mid(message_id),client_psid,direction,occurred_at,source FROM calendar_base',
            read: 'SELECT page_id,pg_temp.unpack_mid(message_id) message_id,client_psid,direction,occurred_at,source FROM calendar_mid',
            query: 'SELECT 1 FROM calendar_mid WHERE page_id=$1 AND message_id=pg_temp.pack_mid($2)', psid: 'client_psid', direction: 'direction' },
        { name: 'calendar_compact', columns: 'page_id uuid NOT NULL,occurred_at timestamptz NOT NULL,message_id bytea NOT NULL,client_psid bytea NOT NULL,outbound boolean NOT NULL,manual_source boolean NOT NULL',
            insert: "SELECT page_id,occurred_at,pg_temp.pack_mid(message_id),pg_temp.pack_psid(client_psid),direction='out',source='outbound' FROM calendar_base",
            read: "SELECT page_id,pg_temp.unpack_mid(message_id) message_id,pg_temp.unpack_psid(client_psid) client_psid,CASE WHEN outbound THEN 'out' ELSE 'in' END direction,occurred_at,CASE WHEN manual_source THEN 'outbound' ELSE 'facebook' END source FROM calendar_compact",
            query: 'SELECT 1 FROM calendar_compact WHERE page_id=$1 AND message_id=pg_temp.pack_mid($2)', psid: 'client_psid', direction: 'outbound' },
        { name: 'calendar_dictionary', page: 'page_ref', columns: 'page_ref integer NOT NULL REFERENCES page_dictionary(page_ref),occurred_at timestamptz NOT NULL,message_id bytea NOT NULL,client_psid bytea NOT NULL,outbound boolean NOT NULL,manual_source boolean NOT NULL',
            insert: "SELECT d.page_ref,b.occurred_at,pg_temp.pack_mid(b.message_id),pg_temp.pack_psid(b.client_psid),b.direction='out',b.source='outbound' FROM calendar_base b JOIN page_dictionary d USING(page_id)",
            read: "SELECT d.page_id,pg_temp.unpack_mid(b.message_id) message_id,pg_temp.unpack_psid(b.client_psid) client_psid,CASE WHEN b.outbound THEN 'out' ELSE 'in' END direction,b.occurred_at,CASE WHEN b.manual_source THEN 'outbound' ELSE 'facebook' END source FROM calendar_dictionary b JOIN page_dictionary d USING(page_ref)",
            query: 'SELECT 1 FROM calendar_dictionary WHERE page_ref=(SELECT page_ref FROM page_dictionary WHERE page_id=$1) AND message_id=pg_temp.pack_mid($2)', psid: 'client_psid', direction: 'outbound' },
    ];
    for (const v of variants.filter(v => !scopeOnce || ['calendar_base', 'calendar_dictionary'].includes(v.name))) {
        const start = performance.now();
        if (!v.created) {
            await db.query('CREATE TEMP TABLE ' + v.name + '(' + v.columns + ',PRIMARY KEY(' + (v.page || 'page_id') + ',message_id))');
            await db.query('INSERT INTO ' + v.name + ' ' + v.insert);
            await db.query('CREATE INDEX ON ' + v.name + '(' + (v.page || 'page_id') + ',occurred_at)');
            await db.query('CREATE INDEX ON ' + v.name + '(' + (v.page || 'page_id') + ',' + v.psid + ',' + v.direction + ',occurred_at)');
        }
        const constructionMs = performance.now() - start;
        await db.query('ANALYZE ' + v.name);
        const restored = await hash(v.read); assert.deepEqual(restored, baselineHash, 'A calendar field changed');
        const sizes = (await db.query('SELECT pg_table_size($1::regclass)::int table_bytes,pg_indexes_size($1::regclass)::int index_bytes,pg_total_relation_size($1::regclass)::int total_bytes', [v.name])).rows[0];
        const dictionary = v.page ? Number((await db.query("SELECT pg_total_relation_size('page_dictionary') bytes")).rows[0].bytes) : 0;
        const plan = (await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + v.query, [record.page_id, record.message_id])).rows[0]['QUERY PLAN'][0];
        assert(!nodes(plan.Plan).some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === v.name), 'Exact lookup scanned calendar history');
        const pageColumn = v.page || 'page_id', outgoing = ['calendar_compact', 'calendar_dictionary'].includes(v.name) ? 'outbound' : 'direction';
        let responseParameters = [scopedPages], mappingMs = 0;
        if (scopeOnce && v.page) {
            const mappingStart = performance.now();
            responseParameters = [(await db.query('SELECT page_ref FROM page_dictionary WHERE page_id=ANY($1::uuid[])', [scopedPages])).rows.map(row => row.page_ref)];
            mappingMs = performance.now() - mappingStart;
        }
        const pageScope = v.page ? scopeOnce ? 'm.page_ref=ANY($1::int[])' : 'm.page_ref IN(SELECT page_ref FROM page_dictionary WHERE page_id=ANY($1::uuid[]))' : 'm.page_id=ANY($1::uuid[])';
        const inbound = outgoing === 'outbound' ? 'NOT m.outbound' : "m.direction='in'";
        const outbound = outgoing === 'outbound' ? 'r.outbound' : "r.direction='out'";
        const responseQuery = `SELECT (m.occurred_at AT TIME ZONE 'Asia/Manila')::date::text AS work_date,count(*)::int inbound,
            count(*) FILTER(WHERE EXISTS(SELECT 1 FROM ${v.name} r WHERE r.${pageColumn}=m.${pageColumn}
            AND r.client_psid=m.client_psid AND ${outbound} AND r.occurred_at>=m.occurred_at
            AND r.occurred_at<(((m.occurred_at AT TIME ZONE 'Asia/Manila')::date+1)::timestamp AT TIME ZONE 'Asia/Manila')))::int answered
            FROM ${v.name} m WHERE ${pageScope} AND ${inbound} AND m.occurred_at>='2026-11-01'::timestamptz
            AND m.occurred_at<'2026-12-01'::timestamptz GROUP BY 1 ORDER BY 1`;
        const responseRows = (await db.query(responseQuery, responseParameters)).rows;
        const responseTimes = [];
        for (let n = 0; n < 3; n++) {
            const p = (await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + responseQuery, responseParameters)).rows[0]['QUERY PLAN'][0];
            responseTimes.push(p['Execution Time']);
        }
        responseTimes.sort((a, b) => a - b);
        if (v.name === 'calendar_base') report.response_reference = responseRows;
        else assert.deepEqual(responseRows, report.response_reference, 'Scoped response counts changed');
        assert(responseRows.some(row => row.answered > 0), 'Fixture must include actual matched responses');
        report.variants.push({ name: v.name, ...sizes, dictionary_bytes: dictionary, combined_bytes: sizes.total_bytes + dictionary,
            construction_ms: +constructionMs.toFixed(2), restored_rows: restored.rows, restored_sha256: restored.sha256,
            lookup_ms: plan['Execution Time'], lookup_node_types: nodes(plan.Plan).map(n => n['Node Type']),
            scoped_response_days: responseRows.length, scope_mapping_ms: +mappingMs.toFixed(2), scoped_response_p50_ms: responseTimes[1] });
        console.log(JSON.stringify({ stage: 'variant-complete', name: v.name, combined_bytes: sizes.total_bytes + dictionary }));
    }
    for (const v of report.variants) v.saving_percent = +(100 * (1 - v.combined_bytes / report.variants[0].combined_bytes)).toFixed(2);
    await db.query('SAVEPOINT duplicate_test');
    await assert.rejects(db.query('INSERT INTO calendar_dictionary SELECT * FROM calendar_dictionary LIMIT 1'), error => error.code === '23505');
    await db.query('ROLLBACK TO duplicate_test');
    report.checks.push('all 100000 complete records identical across tested layouts', 'exact uniqueness retained', 'all exact message lookups use calendar indexes',
        'Page-scoped monthly inbound and matched-response counts identical');
    report.passed = true;
} catch (error) { report.passed = false; report.error = error.message; report.code = error.code; process.exitCode = 1; }
finally {
    await db.query('ROLLBACK').catch(() => {}); await db.end().catch(() => {});
    if (started) {
        report.local_server_stopped = (await command(['stop', '-D', data, '-m', 'fast', '-w', '-t', '20'])).code === 0;
        if (!report.local_server_stopped) { report.passed = false; process.exitCode = 1; }
    }
    report.finished_at = new Date().toISOString();
    fs.writeFileSync(directory + '/calendar-layout' + (scopeOnce ? '-scope-once' : '') + '-pg17.json', JSON.stringify(report, null, 2)); console.log(JSON.stringify(report));
}
