// Small read-only source samples; all layout/compression work is local PG17.
// No raw sample exports or record logging. Local PG17 uses disposable disk files.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';
import { archiveCapacityAvailable } from './lib/event-archive-local.mjs';
import { encodeEventKey, decodeEventKey } from '../src/lib/veo-event-archive-codec.mjs';

assert(process.argv[2] === '--sample', 'Usage: node scripts/research-event-layout-pg17.mjs --sample');
const root=path.resolve('.vercel/physical-reclaim-20261202'),binary=path.join(root,'tools/pgsql/bin'),data=path.join(root,'tools/local-data');
const directory='.vercel/storage-next-20261202',database='veo_event_research_'+Date.now();
const config={host:'127.0.0.1',port:55439,user:'postgres',database,connectionTimeoutMillis:4000,query_timeout:15000};
const admin=new pg.Client({...config,database:'postgres'}),local=new pg.Client(config);
const env=parseEnv(fs.readFileSync('.env.local','utf8')),target=assertProjectCredentials(env,'mjuluaqrvbnycisnarzi');
const live=new pg.Client({connectionString:target.connectionString,ssl:{rejectUnauthorized:false},application_name:'veo-event-layout-copy-only',connectionTimeoutMillis:8000,query_timeout:2500});
live.on('error',()=>{});
const report={at:new Date().toISOString(),project:'mjuluaqrvbnycisnarzi',production_business_rows_changed:0,
    production_schema_changes:0,vercel_invocations:0,storage_requests:0,raw_sample_exports_written:0,
    local_sample_database_disposable:true,windows:[],variants:[]};
let started=false,created=false;const records=[];
const command=args=>new Promise((resolve,reject)=>{
    const child=spawn(path.join(binary,'pg_ctl.exe'),args,{windowsHide:true,env:{...process.env,PATH:binary+';'+process.env.PATH},stdio:['ignore','pipe','pipe']});
    let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);child.on('error',reject);child.on('exit',code=>resolve({code,output}));
});
function nodes(plan){return[plan,...(plan.Plans||[]).flatMap(nodes)];}
const columns=[['event_key','text NOT NULL'],['page_id','uuid NOT NULL'],['occurred_at','timestamptz NOT NULL'],['payload','jsonb NOT NULL'],
    ['status',"text NOT NULL CHECK(status IN('queued','processing','done'))"],['attempts','integer NOT NULL'],['lease_until','timestamptz'],
    ['last_error','text'],['next_attempt_at','timestamptz NOT NULL'],['received_at','timestamptz NOT NULL'],['conversation_key','text']];
const ordered=['page_id','occurred_at','next_attempt_at','received_at','lease_until','attempts','status','event_key','conversation_key','last_error','payload'];
const checksum=lines=>{const h=createHash('sha256');for(const line of lines)h.update(line).update('\n');return h.digest('hex');};
try{
    // Do not read customer records if the isolated local cluster is unavailable.
    assert.equal((await command(['status','-D',data])).code,3,'Local test cluster is already in use');
    await live.connect();
    await live.query("SET default_transaction_read_only=on;SET statement_timeout='1500ms';SET lock_timeout='250ms';SET work_mem='1MB';SET max_parallel_workers_per_gather=0;SET jit=off;SET timezone='UTC';SET datestyle='ISO,YMD'");
    const health=async()=>{const h=(await live.query('SELECT public.veo_storage_status() h')).rows[0].h;report.last_health=h;assert(archiveCapacityAvailable(h),'DEFER: source-read resource admission');};
    await health();
    const blocks=Number((await live.query("SELECT ceil(pg_relation_size('public.veo_event_inbox')::numeric/8192)::int blocks")).rows[0].blocks);
    let bytes=0;
    for(const start of new Set([0,.25,.5,.75].map(fraction=>Math.floor(blocks*fraction)))){
        await health();const end=Math.min(start+8,blocks),args=['('+start+',0)','('+end+',0)'];
        const sql='SELECT row_to_json(t)::text line FROM public.veo_event_inbox t WHERE ctid >= $1::tid AND ctid < $2::tid LIMIT 200';
        const plan=(await live.query('EXPLAIN(FORMAT JSON) '+sql,args)).rows[0]['QUERY PLAN'][0].Plan;
        assert(nodes(plan).every(n=>['Limit','Tid Range Scan'].includes(n['Node Type']))&&nodes(plan).some(n=>n['Node Type']==='Tid Range Scan'),'Unbounded source sampling plan rejected');
        const before=performance.now(),rows=(await live.query(sql,args)).rows;
        for(const row of rows){bytes+=Buffer.byteLength(row.line);assert(bytes<=2*1048576,'Sample memory ceiling exceeded');records.push(row.line);}
        report.windows.push({start,end,rows:rows.length,ms:+(performance.now()-before).toFixed(2)});
    }
    report.source_schema=(await live.query(`SELECT attname,format_type(atttypid,atttypmod) type,attnotnull FROM pg_attribute
        WHERE attrelid='public.veo_event_inbox'::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum`)).rows;
    assert.deepEqual(report.source_schema.map(c=>c.attname),columns.map(c=>c[0]));
    const sourceIndexes=(await live.query(`SELECT pg_get_indexdef(indexrelid) definition FROM pg_index
        WHERE indrelid='public.veo_event_inbox'::regclass AND NOT indisprimary ORDER BY indexrelid`)).rows.map(r=>r.definition);
    const messagePredicate=(await live.query("SELECT pg_get_functiondef('public.veo_event_is_customer_message(jsonb)'::regprocedure) definition")).rows[0].definition;
    report.source_incoming_foreign_keys=Number((await live.query("SELECT count(*)::int n FROM pg_constraint WHERE confrelid='public.veo_event_inbox'::regclass")).rows[0].n);
    await live.end();report.source_connection_closed_before_local_trials=true;
    assert(records.length>0,'No bounded source records available');
    report.sampled_rows=records.length;report.sampled_json_bytes=bytes;
    const parsed=records.map(line=>JSON.parse(line));
    report.sample_summary={with_payload:parsed.filter(r=>Object.keys(r.payload).length>0).length,
        completed:parsed.filter(r=>r.status==='done').length,archive_age_eligible:parsed.filter(r=>r.status==='done'&&Object.keys(r.payload).length===0&&r.last_error===null&&r.lease_until===null&&Date.parse(r.received_at)<Date.now()-7*86400000).length,
        original_key_bytes:0,encoded_key_bytes:0,codec_roundtrips:0};
    for(const record of parsed){const encoded=encodeEventKey(record.event_key);assert.equal(decodeEventKey(encoded),record.event_key);
        report.sample_summary.original_key_bytes+=Buffer.byteLength(record.event_key);report.sample_summary.encoded_key_bytes+=encoded.length;report.sample_summary.codec_roundtrips++;}
    const launch=await command(['start','-D',data,'-l',path.join(root,'local-server.log'),'-o','-h 127.0.0.1 -p 55439 -c shared_buffers=16MB -c max_connections=15 -c max_wal_senders=0 -c wal_level=minimal','-w','-t','20']);
    assert.equal(launch.code,0,'Local PostgreSQL launch failed');started=true;
    await admin.connect();await admin.query('CREATE DATABASE '+database);created=true;await local.connect();
    report.local_version=(await local.query('SHOW server_version')).rows[0].server_version;assert(report.local_version.startsWith('17.'));
    await local.query("SET statement_timeout='10s';SET work_mem='2MB';SET maintenance_work_mem='4MB';SET max_parallel_workers_per_gather=0;SET max_parallel_maintenance_workers=0;SET jit=off;SET timezone='UTC';SET datestyle='ISO,YMD';CREATE SCHEMA app_private");
    await local.query(messagePredicate);
    const migration=fs.readFileSync('supabase/migrations/202612020002_veo_completed_event_archives.sql','utf8');
    const codec=migration.match(/CREATE FUNCTION app_private\.veo_archive_key\(p_key text\)[\s\S]+?END \$\$;/)?.[0];assert(codec,'Archive identity codec not found');await local.query(codec);
    const edgeKeys=['0:messaging:m_AA','18446744073709551615:standby:m__w','0:changes:'+'a'.repeat(64),
        '18446744073709551616:messaging:m_AA','01:messaging:m_AA','1:messaging:m_AB','1:messaging:m_AA=',
        'custom:保留😀\noriginal','1:changes:'+'A'.repeat(64)];
    const keyInputs=[...parsed.map(row=>row.event_key),...edgeKeys];
    const encodedKeys=(await local.query('SELECT app_private.veo_archive_key(k) encoded FROM unnest($1::text[]) k',[keyInputs])).rows;
    encodedKeys.forEach((row,index)=>{assert(Buffer.from(row.encoded).equals(encodeEventKey(keyInputs[index])));assert.equal(decodeEventKey(row.encoded),keyInputs[index]);});
    report.sql_js_exact_identity_agreement=keyInputs.length;
    // Queue claims use the text event key to break ties in received_at. A
    // reversible encoding alone does not establish identical claim ordering.
    const orderingKeys=Array.from({length:256},(_,i)=>'1:messaging:m_'+Buffer.from([i]).toString('base64url'));
    const ordering=(await local.query(`SELECT array_agg(k ORDER BY k COLLATE "C") text_order,
        array_agg(k ORDER BY app_private.veo_archive_key(k)) binary_order FROM unnest($1::text[]) k`,[orderingKeys])).rows[0];
    report.queue_ordering={tested_tied_timestamp_keys:orderingKeys.length,text_collation:'C',
        binary_key_order_preserves_text_tiebreaker:JSON.stringify(ordering.text_order)===JSON.stringify(ordering.binary_order)};
    let originalHash;
    for(const variant of [
        {name:'original'}, {name:'payload_main_512',storage:'MAIN',target:512},
        {name:'payload_main_256',storage:'MAIN',target:256}, {name:'payload_extended_512',storage:'EXTENDED',target:512},
        {name:'field_order',ordered:true}, {name:'binary_key',packed:true}, {name:'binary_key_field_order',packed:true,ordered:true}
    ]){
        const table='trial_'+variant.name;
        const layout=(variant.ordered?ordered:columns.map(c=>c[0])).map(name=>{let type=columns.find(c=>c[0]===name)[1];if(variant.packed&&name==='event_key')type='bytea NOT NULL';return name+' '+type;});
        await local.query('CREATE TABLE '+table+'('+layout.join(',')+',PRIMARY KEY(event_key))'+(variant.target?' WITH(toast_tuple_target='+variant.target+')':''));
        if(variant.storage)await local.query('ALTER TABLE '+table+' ALTER COLUMN payload SET STORAGE '+variant.storage);
        for(let i=0;i<sourceIndexes.length;i++){
            const suffix=sourceIndexes[i].slice(sourceIndexes[i].indexOf(' USING '));
            await local.query('CREATE INDEX '+table+'_i'+i+' ON '+table+suffix);
        }
        const insertStart=performance.now();
        for(let offset=0;offset<records.length;offset+=100){
            const lines=variant.packed?parsed.slice(offset,offset+100).map(row=>JSON.stringify({...row,event_key:'\\x'+encodeEventKey(row.event_key).toString('hex')})):records.slice(offset,offset+100);
            await local.query('INSERT INTO '+table+' SELECT * FROM json_populate_recordset(NULL::'+table+',$1::json)',['['+lines.join(',')+']']);
        }
        const insertMs=performance.now()-insertStart;
        let restored;
        if(!variant.packed){
            restored=(await local.query('SELECT to_jsonb(t)::text line FROM '+table+' t ORDER BY event_key')).rows.map(row=>row.line);
        }else{
            // Decode every key via the checked application codec, then reserialize
            // the original typed row in PostgreSQL to retain timestamp precision.
            const rows=(await local.query('SELECT event_key FROM '+table)).rows;
            await local.query('CREATE TEMP TABLE restore_keys(encoded bytea PRIMARY KEY,original text NOT NULL)');
            for(let offset=0;offset<rows.length;offset+=100){const batch=rows.slice(offset,offset+100);
                await local.query('INSERT INTO restore_keys SELECT * FROM unnest($1::bytea[],$2::text[])',[batch.map(row=>row.event_key),batch.map(row=>decodeEventKey(row.event_key))]);}
            const fields=columns.map(([name])=>name==='event_key'?'k.original':'t.'+name);
            restored=(await local.query('SELECT to_jsonb(ROW('+fields.join(',')+')::trial_original)::text line FROM '+table+' t JOIN restore_keys k ON k.encoded=t.event_key ORDER BY k.original')).rows.map(row=>row.line);
            await local.query('DROP TABLE restore_keys');
        }
        const hash=checksum(restored);originalHash??=hash;assert.equal(hash,originalHash,'A retained event column changed');assert.equal(restored.length,records.length);
        const sizes=(await local.query('SELECT pg_total_relation_size($1::regclass)::int total_bytes,pg_relation_size($1::regclass)::int heap_bytes,pg_indexes_size($1::regclass)::int index_bytes',[table])).rows[0];
        const key=variant.packed?encodeEventKey(parsed[0].event_key):parsed[0].event_key;
        await local.query('ANALYZE '+table);
        const lookupTimes=[];
        for(let attempt=0;attempt<4;attempt++){
            const plan=(await local.query('EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) SELECT * FROM '+table+' WHERE event_key=$1',[key])).rows[0]['QUERY PLAN'][0];
            assert(nodes(plan.Plan).some(n=>n['Node Type'].includes('Index')),'Exact event lookup lost its index');
            if(attempt>0)lookupTimes.push(plan['Execution Time']);
        }
        lookupTimes.sort((a,b)=>a-b);
        await local.query('BEGIN');await local.query('SAVEPOINT duplicate_check');
        let duplicate=false;try{await local.query('INSERT INTO '+table+' SELECT * FROM '+table+' WHERE event_key=$1',[key]);}catch(error){assert.equal(error.code,'23505');duplicate=true;}
        await local.query('ROLLBACK');assert(duplicate,'Exact identity duplicate was accepted');
        report.variants.push({...variant,...sizes,insert_ms:+insertMs.toFixed(2),warm_lookup_median_ms:lookupTimes[1],
            restored_rows:restored.length,restored_sha256:hash,duplicate_rejected:true,
            saving_percent:+(100*(1-sizes.total_bytes/(report.variants[0]?.total_bytes||sizes.total_bytes))).toFixed(2)});
    }
    report.passed=true;
}catch(error){report.passed=false;report.error=error.message;report.code=error.code;report.deferred=error.message.startsWith('DEFER:');process.exitCode=1;}
finally{
    records.length=0;await live.end().catch(()=>{});await local.query('ROLLBACK').catch(()=>{});await local.end().catch(()=>{});
    if(created){try{await admin.query('DROP DATABASE '+database);report.local_database_removed=true;}catch(error){report.cleanup_error=error.code;report.passed=false;process.exitCode=1;}}
    await admin.end().catch(()=>{});
    if(started){report.local_server_stopped=(await command(['stop','-D',data,'-m','fast','-w','-t','20'])).code===0;if(!report.local_server_stopped){report.passed=false;process.exitCode=1;}}
    report.finished_at=new Date().toISOString();fs.mkdirSync(directory,{recursive:true});
    fs.writeFileSync(directory+'/event-layout-pg17.json',JSON.stringify(report,null,2));
    console.log(JSON.stringify({passed:report.passed,error:report.error,code:report.code,deferred:report.deferred,sampled_rows:report.sampled_rows,
        sample_summary:report.sample_summary,windows:report.windows,variants:report.variants,queue_ordering:report.queue_ordering,
        local_database_removed:report.local_database_removed,local_server_stopped:report.local_server_stopped}));
}
