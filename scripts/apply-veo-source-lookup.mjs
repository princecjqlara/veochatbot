// Supervised removal of one overlapping nonunique reporting index. A commit
// requires a matching rollback rehearsal. Only aggregate results leave SQL.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {maintenanceClient,beginMaintenance} from './lib/veo-paused-maintenance.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';

const db=maintenanceClient(),token=process.argv[2];
const item=schemaMigrationPlan().find(i=>i.name==='202612150016_veo_source_lookup.sql');
const report={passed:false,commit:!!token,at:new Date().toISOString()};
let stage='preflight';
const one=async sql=>(await db.query(sql)).rows[0];
const state=()=>one(`SELECT pg_database_size(current_database())::int database,
 pg_total_relation_size('public.ad_contact_sources')::int bytes,
 pg_relation_filenode('public.ad_contact_sources') heap,
 pg_relation_filenode('public.ad_contact_sources_pkey') pk,
 coalesce(pg_relation_size(to_regclass('public.idx_ad_contact_sources_page_first')),0)::int old_index,
 (SELECT bool_and(indisvalid AND indisready AND indislive) FROM pg_index WHERE indrelid='public.ad_contact_sources'::regclass) valid,
 (SELECT md5(string_agg(pg_get_indexdef(indexrelid),chr(10) ORDER BY indexrelid)) FROM pg_index
   WHERE indrelid='public.ad_contact_sources'::regclass AND indexrelid IS DISTINCT FROM to_regclass('public.idx_ad_contact_sources_page_first')) other_indexes,
 count(*)::int n, count(*) FILTER(WHERE attribution_status='verified_inline')::int verified,
 encode(sha256(convert_to(string_agg(md5(to_jsonb(s)::text),'' ORDER BY contact_id),'UTF8')),'hex') checksum
 FROM public.ad_contact_sources s`);
const checks={
    calendar:`SELECT to_jsonb(c) v FROM pg_temp.focus f CROSS JOIN LATERAL
      public.ad_calendar_cohort_rows(ARRAY[f.page_id],f.d,f.d+interval '1 day',NULL,false) c`,
    conversion:`SELECT public.get_conversion_report_inputs(ARRAY[page_id],d-interval '6 days',d+interval '1 day',NULL,1000) v FROM pg_temp.focus`,
    refresh:`SELECT public.get_conversion_refresh_candidates(ARRAY[page_id],d-interval '6 days',d+interval '1 day','{}'::uuid[],8) v FROM pg_temp.focus`,
    by_ad:`SELECT jsonb_build_array(page_id,first_inquiry_at::date,origin_ad_id,count(*),count(DISTINCT contact_id)) v
     FROM public.ad_contact_sources GROUP BY page_id,first_inquiry_at::date,origin_ad_id`,
    by_range:`SELECT to_jsonb(s) v FROM pg_temp.focus f CROSS JOIN LATERAL
      (SELECT contact_id,origin_ad_id,first_inquiry_at,inquiry_basis,attribution_status
         FROM public.ad_contact_sources WHERE page_id=f.page_id AND first_inquiry_at>=f.d
           AND first_inquiry_at<f.d+interval '1 day' ORDER BY first_inquiry_at,origin_ad_id,contact_id LIMIT 1000) s`
};
async function compare(){
    const results={};
    for(const [name,q] of Object.entries(checks)){
        stage=name;
        const sql=`SELECT count(*)::int n, encode(sha256(convert_to(string_agg(md5(v::text),'' ORDER BY md5(v::text)),'UTF8')),'hex') checksum FROM (${q}) r`;
        const initial=await one(sql);
        const start=performance.now();
        assert.deepEqual(await one(sql),initial);
        results[name]={...initial,ms:Math.round(performance.now()-start)};
        assert(initial.n>0 && initial.checksum);
    }
    return results;
}
const options="SET LOCAL timezone='Asia/Manila';SET LOCAL jit=off;SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL statement_timeout='15s'";
try{
    assert(item && (process.argv.length===2 || (process.argv.length===3 && /^--commit=[a-f0-9]{64}$/.test(token))));
    await db.connect();
    await beginMaintenance(db,[item.name],report,{repeatableRead:true});
    await db.query(options);
    stage='baseline';
    const before=report.before=await state();
    assert(before.valid && before.n===23145 && before.verified===1594 && before.heap===23998 && before.pk===26035 && before.old_index>=1000000);
    await db.query(`CREATE TEMP TABLE focus ON COMMIT DROP AS
       SELECT page_id,date_trunc('day',first_inquiry_at) d FROM public.ad_contact_sources
       GROUP BY 1,2 ORDER BY count(*) DESC,1,2 LIMIT 1`);
    const baseline=report.baseline=await compare();
    report.fingerprint=digest(JSON.stringify([item.sha256,before.heap,before.other_indexes,before.checksum,
        Object.values(baseline).map(row=>row.checksum)]));
    stage='authorization';
    if(token){
        const file=readFileSync('../../.report-work/apply-veo-source-lookup-trial.json');
        const proof=JSON.parse(file.toString(file.readUInt16LE(0)===0xfeff?'utf16le':'utf8').replace(/^\uFEFF/,''));
        assert(proof.passed && !proof.commit && proof.fingerprint===report.fingerprint);
        assert.equal(token,'--commit='+report.fingerprint);
    }
    stage='install';
    await db.query(item.sql);
    const trial=report.trial=await state();
    assert(trial.old_index===0 && before.bytes-trial.bytes>=before.old_index);
    for(const k of ['heap','pk','valid','other_indexes','n','verified','checksum'])assert.equal(trial[k],before[k]);
    const checked=report.checked=await compare();
    for(const k of Object.keys(baseline)){
        assert.equal(checked[k].checksum,baseline[k].checksum);
        assert(checked[k].ms<=Math.max(300,baseline[k].ms*2));
    }
    stage='receipt';
    await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',[item.name,item.sha256,RESTORED_PROJECT]);
    await db.query(token?'COMMIT':'ROLLBACK');
    stage='postcheck';
    await db.query('BEGIN READ ONLY;'+options);
    const after=report.after=await state();
    for(const k of Object.keys(before))if(k!=='database')assert.equal(after[k],(token?trial:before)[k]);
    assert.equal((await db.query('SELECT FROM app_private.veobot_project_migrations WHERE filename=$1 AND sha256=$2',[item.name,item.sha256])).rowCount,token?1:0);
    await db.query('ROLLBACK');
    report.passed=true;
}catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.error={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
