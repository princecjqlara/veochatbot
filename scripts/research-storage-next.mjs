// Catalog-only live audit. No business DML, schema changes or full history scans.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';

assert(process.argv[2] === '--inspect', 'Usage: node scripts/research-storage-next.mjs --inspect');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8'));
const target = assertProjectCredentials(env, 'mjuluaqrvbnycisnarzi');
const db = new pg.Client({connectionString: target.connectionString, ssl: {rejectUnauthorized:false},
    application_name:'veo-storage-next-read-only', connectionTimeoutMillis:8000, query_timeout:2500});
db.on('error',()=>{});
const report={at:new Date().toISOString(),project:'mjuluaqrvbnycisnarzi',read_only:true,
    production_business_rows_changed:0,production_schema_changes:0,vercel_invocations:0,storage_requests:0,queries:[]};
const deadline=Date.now()+25000;
async function query(name,sql,values=[]){
    assert(Date.now()<deadline,'Catalog audit deadline reached');
    const start=performance.now();
    const result=await db.query(sql,values);
    report.queries.push({name,ms:+(performance.now()-start).toFixed(2)});
    return result.rows;
}
try{
    await db.connect();
    await db.query("SET default_transaction_read_only=on;SET statement_timeout='1500ms';SET lock_timeout='250ms';SET work_mem='1MB';SET jit=off;SET max_parallel_workers_per_gather=0");
    assert.equal((await db.query('SHOW default_transaction_read_only')).rows[0].default_transaction_read_only,'on');
    report.health=(await query('health','SELECT public.veo_storage_status() h'))[0].h;
    report.database_bytes=(await query('database','SELECT pg_database_size(current_database())::text bytes'))[0].bytes;
    report.relations=await query('relations',`SELECT n.nspname schema,c.relname name,
        pg_relation_size(c.oid)::text heap_bytes,pg_total_relation_size(c.reltoastrelid)::text toast_bytes,
        pg_indexes_size(c.oid)::text index_bytes,pg_total_relation_size(c.oid)::text total_bytes,
        c.reltuples::bigint::text estimated_rows,s.n_dead_tup::text estimated_dead_rows,c.reloptions
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_stat_user_tables s ON s.relid=c.oid
        WHERE c.relkind IN('r','m') AND n.nspname IN('public','app_private','storage','auth','cron')
        ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 35`);
    report.indexes=await query('indexes',`SELECT n.nspname schema,t.relname table_name,c.relname name,
        pg_relation_size(c.oid)::text bytes,i.indisunique,i.indisprimary,i.indisvalid,i.indisready,
        i.indnkeyatts,i.indnatts,pg_get_expr(i.indpred,i.indrelid) predicate,pg_get_indexdef(i.indexrelid) definition,
        s.idx_scan::text recorded_scans,(SELECT count(*)::int FROM pg_constraint k WHERE k.conindid=c.oid) constraint_uses
        FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid
        JOIN pg_namespace n ON n.oid=t.relnamespace LEFT JOIN pg_stat_user_indexes s ON s.indexrelid=c.oid
        WHERE n.nspname IN('public','app_private') AND pg_relation_size(c.oid)>524288
        ORDER BY pg_relation_size(c.oid) DESC LIMIT 65`);
    report.exact_duplicate_indexes=await query('duplicate_indexes',`SELECT a.indexrelid::regclass::text first_index,
        b.indexrelid::regclass::text second_index FROM pg_index a JOIN pg_index b ON a.indrelid=b.indrelid AND a.indexrelid<b.indexrelid
        JOIN pg_class t ON t.oid=a.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
        WHERE n.nspname IN('public','app_private') AND a.indisvalid AND b.indisvalid
        AND a.indisunique=b.indisunique AND a.indnkeyatts=b.indnkeyatts AND a.indnatts=b.indnatts
        AND a.indkey=b.indkey AND a.indclass=b.indclass AND a.indcollation=b.indcollation AND a.indoption=b.indoption
        AND a.indexprs::text IS NOT DISTINCT FROM b.indexprs::text AND a.indpred::text IS NOT DISTINCT FROM b.indpred::text`);
    report.columns=await query('large_table_columns',`SELECT c.relname table_name,a.attname name,
        format_type(a.atttypid,a.atttypmod) type,a.attstorage storage,a.attcompression compression,
        s.avg_width,s.null_frac FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        LEFT JOIN pg_stats s ON s.schemaname=n.nspname AND s.tablename=c.relname AND s.attname=a.attname
        WHERE n.nspname IN('public','app_private') AND c.relname IN('veo_event_inbox','contacts','veo_audit',
        'chatbot_knowledge_chunks','veo_event_archive_keys','veo_calendar_messages_compact') AND a.attnum>0 AND NOT a.attisdropped
        ORDER BY c.relname,a.attnum`);
    report.event_dependents=await query('event_dependents',`SELECT oid::regprocedure::text signature,
        position('veo_event_inbox' IN prosrc)>0 inbox,position('veo_archive_key' IN prosrc)>0 replay_codec
        FROM pg_proc WHERE prokind IN('f','p') AND (position('veo_event_inbox' IN prosrc)>0 OR position('veo_archive_key' IN prosrc)>0)
        ORDER BY 1`);
    report.archive_control=(await query('archive_control',`SELECT enabled,archived_rows,last_commit_at,lease_until,next_run_at,heap_block
        FROM app_private.veo_event_archive_control WHERE singleton`))[0];
    report.archives=await query('archives',`SELECT state,count(*)::int files,sum(row_count)::text rows,
        sum(raw_bytes)::text raw_bytes,sum(compressed_bytes)::text compressed_bytes
        FROM app_private.veo_event_archives GROUP BY state`);
    report.archive_metadata_integrity=(await query('archive_metadata_integrity',`WITH manifests AS MATERIALIZED(
        SELECT archive_number,row_count,object_version,backup_version,raw_sha256,compressed_sha256
        FROM app_private.veo_event_archives WHERE state='committed' ORDER BY archive_number LIMIT 1000
        ),checked AS(SELECT m.*,c.keys,c.first_ordinal,c.last_ordinal FROM manifests m CROSS JOIN LATERAL(
        SELECT count(*)::int keys,min(ordinal) first_ordinal,max(ordinal) last_ordinal
        FROM app_private.veo_event_archive_keys k WHERE k.archive_number=m.archive_number)c)
        SELECT count(*)::int checked_files,coalesce(sum(row_count),0)::int declared_rows,coalesce(sum(keys),0)::int exact_replay_keys,
        count(*) FILTER(WHERE keys<>row_count OR first_ordinal<>0 OR last_ordinal<>row_count-1)::int identity_count_mismatches,
        count(*) FILTER(WHERE object_version IS NULL OR backup_version IS NULL OR raw_sha256!~'^[a-f0-9]{64}$'
            OR compressed_sha256!~'^[a-f0-9]{64}$')::int incomplete_verification_metadata FROM checked`))[0];
    assert.equal(report.archive_metadata_integrity.identity_count_mismatches,0,'Archive identity metadata differs');
    assert.equal(report.archive_metadata_integrity.incomplete_verification_metadata,0,'Archive verification metadata incomplete');
    report.archive_buckets=await query('archive_buckets',`SELECT id,public FROM storage.buckets
        WHERE id IN('veo-event-archives','veo-event-archive-backups') ORDER BY id`);
    assert.equal(report.archive_buckets.length,2,'Archive backup bucket missing');
    assert(report.archive_buckets.every(bucket=>bucket.public===false),'Archive bucket is public');
    report.platform_compression=(await query('compression',"SELECT current_setting('server_version') version,current_setting('default_toast_compression') default_toast_compression"))[0];
    report.passed=true;
}catch(error){report.passed=false;report.error=error.message;report.code=error.code;process.exitCode=1;}
finally{
    await db.end().catch(()=>{});report.finished_at=new Date().toISOString();
    fs.mkdirSync('.vercel/storage-next-20261202',{recursive:true});
    fs.writeFileSync('.vercel/storage-next-20261202/catalog.json',JSON.stringify(report,null,2));
    console.log(JSON.stringify({passed:report.passed,error:report.error,code:report.code,database_bytes:report.database_bytes,
        largest_relations:report.relations?.slice(0,12),exact_duplicate_indexes:report.exact_duplicate_indexes,
        archive_control:report.archive_control,archives:report.archives,archive_metadata_integrity:report.archive_metadata_integrity,
        archive_buckets:report.archive_buckets,platform_compression:report.platform_compression,queries:report.queries}));
}
