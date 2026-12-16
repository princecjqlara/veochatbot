// Supervised removal of one overlapping nonunique reporting index. A commit
// requires a matching rollback rehearsal. Only aggregate results leave SQL.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {maintenanceClient,beginMaintenance} from './lib/veo-paused-maintenance.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';

const db=maintenanceClient(),token=process.argv[2];
const item=schemaMigrationPlan().find(i=>i.name==='202612150017_veo_contact_bot_filter.sql');
const report={passed:false,commit:!!token,at:new Date().toISOString()};
let stage='preflight';
const one=async sql=>(await db.query(sql)).rows[0];
const state=()=>one(`SELECT pg_database_size(current_database())::int database,
 pg_total_relation_size('public.contacts')::int bytes,
 pg_relation_filenode('public.contacts') heap,pg_relation_filenode('public.contacts_pkey') pk,
 pg_relation_filenode('public.contacts_page_id_psid_key') psid,
 pg_relation_size('public.idx_contacts_page_bot_recent')::int bot_index,
 (SELECT indpred IS NOT NULL FROM pg_index WHERE indexrelid='public.idx_contacts_page_bot_recent'::regclass) partial,
 (SELECT count(*)=13 AND bool_and(indisvalid AND indisready AND indislive)
     FROM pg_index WHERE indrelid='public.contacts'::regclass) valid,
 (SELECT md5(string_agg(pg_get_indexdef(indexrelid),chr(10) ORDER BY indexrelid)) FROM pg_index
     WHERE indrelid='public.contacts'::regclass AND indexrelid<>'public.idx_contacts_page_bot_recent'::regclass) other_indexes,
 count(*)::int n,count(*) FILTER(WHERE NOT chatbot_enabled)::int disabled,
 encode(sha256(convert_to(string_agg(md5(to_jsonb(c)::text),'' ORDER BY id),'UTF8')),'hex') checksum
 FROM public.contacts c`);
const checks={};
for(const [filter,condition] of Object.entries({on:'c.chatbot_enabled',off:'NOT c.chatbot_enabled',all:'true'})){
    checks[filter]=`SELECT jsonb_build_array(c.page_id,c.id,c.last_interaction_at,c.chatbot_enabled) v
      FROM public.contacts c WHERE ${condition}`;
    checks[filter+'_first_page']=`SELECT to_jsonb(results) v FROM pg_temp.focus f CROSS JOIN LATERAL
      (SELECT c.* FROM public.contacts c WHERE c.page_id=f.page_id AND ${condition}
       ORDER BY c.last_interaction_at DESC NULLS LAST LIMIT 100) results`;
    checks[filter+'_count']=`SELECT jsonb_build_array(f.page_id,(SELECT count(*) FROM public.contacts c
      WHERE c.page_id=f.page_id AND ${condition})) v FROM pg_temp.focus f`;
}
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
    assert(before.valid && before.n===66972 && before.disabled===32 && before.heap===24020 && before.pk===26163 && before.psid===26161 && before.bot_index>=600000 && !before.partial);
    await db.query(`CREATE TEMP TABLE focus ON COMMIT DROP AS
       SELECT DISTINCT page_id FROM public.contacts`);
    const baseline=report.baseline=await compare();
    assert(baseline.all.n===before.n && baseline.off.n===before.disabled && baseline.on.n===before.n-before.disabled);
    report.fingerprint=digest(JSON.stringify([item.sha256,before.heap,before.other_indexes,before.checksum,
        Object.values(baseline).map(row=>row.checksum)]));
    stage='authorization';
    if(token){
        const file=readFileSync('../../.report-work/apply-veo-bot-filter-trial.json');
        const proof=JSON.parse(file.toString(file.readUInt16LE(0)===0xfeff?'utf16le':'utf8').replace(/^\uFEFF/,''));
        assert(proof.passed && !proof.commit && proof.fingerprint===report.fingerprint);
        assert.equal(token,'--commit='+report.fingerprint);
    }
    stage='install';
    await db.query(item.sql);
    const trial=report.trial=await state();
    assert(trial.partial && before.bytes-trial.bytes>600000);
    for(const k of ['heap','pk','valid','other_indexes','n','disabled','psid','checksum'])assert.equal(trial[k],before[k]);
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
