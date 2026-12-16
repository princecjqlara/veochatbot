// Evaluate only the read portion of the claim. No leases or status updates.
import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';

const db=maintenanceClient();
const plan=schemaMigrationPlan();
const item=plan.find(m=>m.name==='202612150009_veo_pending_queue_indexes.sql');
const original=plan.find(m=>m.name.startsWith('202612080001_')).sql;
const select=original.slice(original.indexOf(' WITH customer_due AS'),original.indexOf(' UPDATE public.veo_event_inbox i'))
    .replaceAll('FOR UPDATE OF i SKIP LOCKED','').replaceAll('claim_limit','20')+
    " SELECT count(*)::int n, md5(string_agg(event_key,',' ORDER BY event_key)) checksum FROM due";
assert(select.startsWith(' WITH customer_due AS')&&!/;|\b(?:update|insert|delete|alter|drop)\b/i.test(select));
const report={passed:false,mode:process.argv[2]?'commit':'rehearsal'};
const one=async sql=>(await db.query(sql)).rows[0];
const state=()=>one(`SELECT pg_database_size(current_database()) bytes,pg_relation_filenode('public.veo_event_inbox') heap,
    pg_relation_size('public.veo_events_conversation_pending')::int lane,
    coalesce(pg_relation_size(to_regclass('public.veo_pending_by_time')),0)::int receipt,
    NOT EXISTS(SELECT FROM pg_index WHERE indrelid='public.veo_event_inbox'::regclass
        AND NOT(indisready AND indisvalid AND indislive)) valid,
    count(*)::int queued, count(*) FILTER(WHERE last_error IS NOT NULL)::int failed, sum(attempts)::bigint attempts
    FROM public.veo_event_inbox WHERE status<>'done'`);
async function timing(){
    const indexes=[...new Set((await db.query('EXPLAIN '+select)).rows
        .flatMap(r=>r['QUERY PLAN'].match(/veo_(?:pending|events)_\w+/g)||[]))];
    const result=await one(select);
    const start=performance.now();
    assert.deepEqual(await one(select),result);
    return {...result,indexes,ms:Math.round(performance.now()-start)};
}
let stage='preflight';
try{
    assert(process.argv.length===2 || (process.argv.length===3 && /^--commit=[a-f0-9]{64}$/.test(process.argv[2])));
    await db.connect();
    await beginMaintenance(db,[item.name],report);
    const body=(await one("SELECT prosrc FROM pg_proc WHERE oid='public.veo_claim_events(integer)'::regprocedure")).prosrc;
    assert(original.includes(body.replaceAll('\r\n','\n')));
    stage='before';
    const old=report.before=await state();
    assert(old.valid&&!old.receipt);
    report.baseline=await timing();
    report.fingerprint=digest(JSON.stringify([item.sha256,old.heap,old.lane,old.queued,old.failed,report.baseline.checksum]));
    if(process.argv[2])assert.equal(process.argv[2],'--commit='+report.fingerprint);
    stage='index';
    await db.query(item.sql);
    stage='compare';
    const trial=report.trial=await state();
    assert(trial.valid&&trial.receipt>0);
    for(const field of ['heap','queued','failed','attempts'])assert.equal(old[field],trial[field]);
    report.proposedReduction=old.lane-trial.lane-trial.receipt;
    assert(report.proposedReduction>3000000);
    report.tested=await timing();
    assert(report.tested.n===20&&report.tested.checksum===report.baseline.checksum);
    assert(report.tested.ms<Math.max(250,report.baseline.ms*1.25)&&report.tested.ms<2000);
    assert(report.tested.indexes.includes('veo_pending_by_time'));
    stage='receipt';
    await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
        [item.name,item.sha256,RESTORED_PROJECT]);
    stage='finish';
    await db.query(process.argv[2]?'COMMIT':'ROLLBACK');
    report.after=await state();
    for(const field of ['heap','queued','failed','attempts','valid','lane','receipt'])
        assert.equal(report.after[field],(process.argv[2]?trial:old)[field]);
    report.passed=true;
} catch(e) {
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
