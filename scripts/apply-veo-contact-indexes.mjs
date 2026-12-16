import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
const db=maintenanceClient();
db.on('error',()=>{process.exitCode=1;});
const one=async(sql,params)=>(await db.query(sql,params)).rows[0];
const state=()=>one(`SELECT pg_database_size(current_database())::int AS database,
 pg_total_relation_size('public.contacts')::int AS contacts,
 pg_relation_filenode('public.contacts') AS heap,pg_relation_filenode('public.contacts_pkey') AS pk,
 pg_relation_filenode('public.contacts_page_id_psid_key') AS psid,
 pg_relation_size('public.idx_contacts_calendar_inquiry')::int AS first_bytes,
 pg_relation_size('public.idx_contacts_conversion_activity')::int AS last_bytes,
 (SELECT count(*)=13 AND bool_and(indisvalid AND indisready AND indislive) FROM pg_index
   WHERE indrelid='public.contacts'::regclass) AS valid,
 (SELECT count(*)::int FROM pg_index WHERE indexrelid IN ('public.idx_contacts_calendar_inquiry'::regclass,
  'public.idx_contacts_conversion_activity'::regclass) AND indpred IS NOT NULL) AS partials,
 count(*)::int AS rows,count(first_interaction_at)::int AS first,count(last_interaction_at)::int AS last
 FROM public.contacts`);
const compare=async()=>{
    const results={};
    for(const [kind,col] of Object.entries({first:'first_interaction_at',last:'last_interaction_at',
        recent:'last_interaction_at DESC NULLS LAST',coalesced:'coalesce(first_interaction_at,created_at)'})){
        const dated=kind==='first'||kind==='last';
        const sql=`SELECT count(*)::int n,encode(sha256(convert_to(string_agg(row_to_json(c)::text,chr(10)),'UTF8')),'hex') checksum
          FROM (SELECT page_id,id,first_interaction_at,last_interaction_at,pipeline_stage FROM public.contacts
          ${dated?'WHERE '+col+" < 'infinity'::timestamptz":''} ORDER BY page_id,${col},id) c`;
        const start=performance.now();
        results[kind]={...await one(sql),ms:Math.round(performance.now()-start)};
    }
    return results;
};
const item=schemaMigrationPlan().find(m=>m.name==='202612150012_veo_contact_date_ranges.sql');
const report={passed:false,mode:process.argv[2]?'commit':'rehearsal'};
let stage='preflight';
try{
    assert(process.argv.length===2 || (process.argv.length===3 && /^--commit=[a-f0-9]{64}$/.test(process.argv[2])));
    await db.connect();
    await beginMaintenance(db,[item.name],report);
    stage='baseline';
    const old=report.before=await state();
    assert(old.valid && !old.partials && old.rows===66972 && old.first===21760 && old.last===4247);
    const base=report.baseline=await compare();
    for(const k of ['first','last','recent','coalesced'])assert.equal(base[k].n,old[k]??old.rows);
    report.fingerprint=digest(JSON.stringify([item.sha256,old.heap,old.pk,old.first_bytes,old.last_bytes,
        Object.values(base).map(row=>row.checksum)]));
    if(process.argv[2])assert.equal(process.argv[2],'--commit='+report.fingerprint);
    stage='install';
    await db.query(item.sql);
    const trial=report.trial=await state();
    assert(trial.valid && trial.partials===2 && old.first_bytes+old.last_bytes-trial.first_bytes-trial.last_bytes>6000000);
    for(const k of ['heap','pk','psid','rows','first','last'])assert.equal(old[k],trial[k]);
    stage='compare';
    const test=report.tested=await compare();
    for(const k of Object.keys(base)){
        assert.equal(test[k].checksum,base[k].checksum);
        assert(test[k].ms<Math.max(1500,base[k].ms*2));
    }
    stage='receipt';
    await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
        [item.name,item.sha256,RESTORED_PROJECT]);
    stage='finish';
    await db.query(process.argv[2]?'COMMIT':'ROLLBACK');
    stage='postcheck';
    const after=report.after=await state(),expected=process.argv[2]?trial:old;
    for(const k in old)if(!['database','contacts'].includes(k))assert.equal(after[k],expected[k]);
    assert.equal((await one('SELECT EXISTS(SELECT FROM app_private.veobot_project_migrations WHERE filename=$1 AND sha256=$2) ok',[item.name,item.sha256])).ok,!!process.argv[2]);
    report.passed=true;
} catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
