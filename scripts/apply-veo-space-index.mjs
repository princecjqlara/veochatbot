import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
import {responseFlags} from './lib/veo-calendar-index-trial.mjs';
const db=maintenanceClient();
db.on('error',()=>{process.exitCode=1;});
const one=async(sql,values)=>(await db.query(sql,values)).rows[0];
const state=()=>one(`SELECT pg_database_size(current_database())::int AS database,
 pg_total_relation_size('app_private.veo_calendar_messages_compact')::int AS calendar,
 pg_relation_size('app_private.veo_calendar_compact_conversation')::int AS lookup,
 pg_relation_filenode('app_private.veo_calendar_messages_compact') AS heap,
 pg_relation_filenode('app_private.veo_calendar_messages_compact_pkey') AS identity_file,
 pg_relation_filenode('app_private.veo_calendar_compact_date') AS date_file,
 pg_get_indexdef('app_private.veo_calendar_compact_conversation'::regclass) LIKE '% USING btree (client_psid, outbound, occurred_at)' AS timed,
 (SELECT count(*)=3 AND bool_and(indisvalid AND indisready AND indislive) FROM pg_index
   WHERE indrelid='app_private.veo_calendar_messages_compact'::regclass) AS valid,
 count(*)::int AS rows,count(*) FILTER(WHERE NOT outbound)::int AS incoming FROM app_private.veo_calendar_messages_compact`);
const checks=async()=> {
    const flags=responseFlags.replaceAll('pg_temp.cal_sample','app_private.veo_calendar_messages_compact');
    const start=performance.now();
    const r=await one(`WITH flags AS MATERIALIZED (${flags})
        SELECT count(*)::int n,count(*) FILTER(WHERE same_day)::int daily,
          count(*) FILTER(WHERE within_day)::int within24,
          encode(sha256(convert_to(string_agg(row_to_json(f)::text,chr(10) ORDER BY page_id,message_id),'UTF8')),'hex') checksum
        FROM flags f`);
    return {...r,ms:Math.round(performance.now()-start)};
};
const item=schemaMigrationPlan().find(m=>m.name==='202612150011_veo_timed_calendar_lookup.sql');
const report={passed:false,mode:process.argv[2]?'commit':'rehearsal'};
let stage='preflight';
try{
    assert(process.argv.length===2 || (process.argv.length===3 && /^--commit=[a-f0-9]{64}$/.test(process.argv[2])));
    await db.connect();
    await beginMaintenance(db,[item.name],report);
    stage='baseline';
    await db.query("SET LOCAL statement_timeout='40s'");
    const old=report.before=await state();
    assert(old.valid && !old.timed && old.rows===441744 && old.incoming===27386);
    const base=report.baseline=await checks();
    assert(base.n===old.incoming && base.daily===25676 && base.within24===26375);
    report.fingerprint=digest(JSON.stringify([item.sha256,old.heap,old.identity_file,old.lookup,old.rows,base.checksum]));
    if(process.argv[2])assert.equal(process.argv[2],'--commit='+report.fingerprint);
    stage='install';
    await db.query(item.sql);
    stage='verify';
    const trial=report.trial=await state();
    assert(trial.timed && trial.valid && old.lookup-trial.lookup>=8000000);
    for(const f of ['heap','identity_file','date_file','rows','incoming'])assert.equal(old[f],trial[f]);
    const test=report.tested=await checks();
    assert.equal(test.checksum,base.checksum);
    assert(test.ms<Math.max(base.ms*2,4000));
    stage='receipt';
    await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
        [item.name,item.sha256,RESTORED_PROJECT]);
    stage='finish';
    await db.query(process.argv[2]?'COMMIT':'ROLLBACK');
    stage='postcheck';
    await db.query("BEGIN READ ONLY; SET LOCAL statement_timeout='40s'; SET LOCAL max_parallel_workers_per_gather=0;SET LOCAL jit=off");
    const after=report.after=await state();
    const expected=process.argv[2]?trial:old;
    for(const f in old)if(!['database','calendar'].includes(f))assert.equal(after[f],expected[f]);
    assert.equal((await one('SELECT EXISTS(SELECT FROM app_private.veobot_project_migrations WHERE filename=$1 AND sha256=$2) ok',[item.name,item.sha256])).ok,!!process.argv[2]);
    await db.query('ROLLBACK');
    report.passed=true;
} catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
