// Run from the paused project. Default rolls back both databases. Only the
// existing, pinned storage-only job may be activated by a signed-off release.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {beginMaintenance,maintenanceClient,storageJob} from './lib/veo-paused-maintenance.mjs';
import {secondaryClient} from './lib/veo-second-database.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
import {controls,idle} from './lib/veo-calendar-handoff.mjs';
import {SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';
import {readOwnerCapacity} from '../src/lib/veo-owner-capacity.mjs';
import {sampleArchiveHost} from './lib/veo-archive-maintenance.mjs';
const core=maintenanceClient(),owner=secondaryClient();
const step=schemaMigrationPlan().find(s=>s.name.startsWith('202612150029_'));
const ownerSql=readFileSync('database/conversation-shards/storage.sql','utf8').replaceAll('\r\n','\n').replace(/^(BEGIN|COMMIT);$/gm,'');
const hash=digest(JSON.stringify([step.sha256,digest(ownerSql),SHARD_OWNER,storageJob]));
const commit=process.argv[2]==='--commit='+hash;
const out={phase:'connect',hash};
const one=async(c,q,p)=>(await c.query(q,p)).rows[0];
const query=(q,p)=>one(core,q,p);
const ownerProof=`SELECT (SELECT count(*) FROM pg_trigger WHERE
 (tgrelid='veo_messages.history'::regclass AND tgname IN ('history_size','history_admission')
 OR tgrelid='veo_messages.customer_profiles'::regclass AND tgname IN ('profile_size','profile_admission'))
 AND tgenabled='O' AND tgfoid='veo_messages.check_growth()'::regprocedure)=4
 AND NOT has_function_privilege('anon','public.veo_history_capacity(uuid)','EXECUTE')
 AND NOT has_function_privilege('authenticated','public.veo_history_capacity(uuid)','EXECUTE')
 AND has_function_privilege('service_role','public.veo_history_capacity(uuid)','EXECUTE') ok`;
async function samplePair(){
    const [main,history_owner]=await Promise.all([sampleArchiveHost(),readOwnerCapacity()]);
    const {h}=await query('SELECT public.veo_record_storage_metrics($1) h',[{...main,history_owner}]);
    assert(h.metrics_fresh && h.resource_metrics_fresh && h.growth.owner_fresh);
    assert(h.growth.owner.database_bytes===history_owner.database_bytes);
    return h;
}
try{
    assert(process.argv.length===2 || (process.argv.length===3 && commit));
    await Promise.all([core.connect(),owner.connect()]);
    const installed=(await query("SELECT to_regclass('app_private.veo_growth_samples') IS NOT NULL ok")).ok;
    out.phase='preflight';
    await beginMaintenance(core,installed?[]:[step.name],out,{calendarTransfer:true});
    assert((await query(idle,[SHARD_OWNER])).ok);
    const job=await query('SELECT jobid,active FROM cron.job WHERE '+storageJob);
    assert(job);
    const before=await query(controls);
    await core.query("SET LOCAL idle_in_transaction_session_timeout='120s';SET LOCAL statement_timeout='25s'");
    out.phase='owner';
    await owner.query("BEGIN; SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='15s'; SET LOCAL idle_in_transaction_session_timeout='120s'");
    assert((await one(owner,'SELECT id FROM veo_messages.identity')).id===SHARD_OWNER);
    const exists=(await one(owner,"SELECT to_regprocedure('public.veo_history_capacity(uuid)') IS NOT NULL ok")).ok;
    if(!exists)await owner.query(ownerSql);
    assert((await one(owner,ownerProof)).ok);
    await owner.query('SAVEPOINT probe;SET LOCAL ROLE service_role');
    const remote=(await one(owner,'SELECT public.veo_history_capacity($1) h',[SHARD_OWNER])).h;
    assert(remote.database_bytes>0 && remote.database_bytes<350000000);
    assert.equal((await one(owner,'SELECT public.veo_history_capacity(gen_random_uuid()) h')).h,null);
    await owner.query('ROLLBACK TO probe');
    out.phase='core';
    if(!installed){
        await core.query(step.sql);
        await core.query("SET LOCAL statement_timeout='25s'");
        await core.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
            [step.name,step.sha256,RESTORED_PROJECT]);
    }
    out.phase='proof';
    assert((await query(`SELECT NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) u
       WHERE has_table_privilege(u,'app_private.veo_growth_samples','SELECT')
         OR has_table_privilege(u,'app_private.veo_owner_capacity','SELECT')) ok`)).ok);
    await core.query('SAVEPOINT trial');
    await core.query(`SELECT app_private.veo_growth_sample(1,300000000,now()-make_interval(hours=>n))
        FROM generate_series(600,1,-1) n`);
    const forecast=await query(`SELECT count(*)::int samples,
        app_private.veo_growth_estimate(1,340000000) risk FROM app_private.veo_growth_samples WHERE shard=1`);
    assert(forecast.samples===192 && forecast.risk.pause_growth && forecast.risk.observed_daily_bytes>100000000);
    const boundary=await query(`SELECT app_private.veo_growth_estimate(2,313938225) safe,
        app_private.veo_growth_estimate(2,313938226) reserve`);
    assert(!boundary.safe.pause_growth && boundary.reserve.pause_growth);
    await core.query("SELECT app_private.veo_sample_owner(jsonb_build_object('available',false))");
    const stale=(await query('SELECT public.veo_storage_status() h')).h.growth;
    assert(!stale.owner_fresh && stale.pause_imports && stale.owner===null);
    await core.query("SELECT app_private.veo_sample_owner(jsonb_build_object('available',true,'database_bytes',350000000,'disk_size_bytes',2000000000,'disk_available_bytes',1000000000,'sample_epoch',floor(extract(epoch FROM now()))::bigint))");
    const full=(await query('SELECT public.veo_storage_status() h')).h.growth;
    assert(full.owner_fresh && full.pause_imports);
    await core.query('ROLLBACK TO trial');
    out.phase='archive';
    const gate=(await query('SELECT public.veo_event_archive_readiness() gate')).gate;
    out.gate=gate;
    if(gate.ready){
        assert(gate.max_batches>=1&&gate.max_batches<=4);
        if(!gate.resume_staged)assert(gate.max_batches*524288+gate.recent_pair_bytes<=6000000 &&
          gate.max_batches*524288+gate.storage_bytes<=650000000);
    }
    await core.query('SAVEPOINT archive_test');
    await core.query("UPDATE app_private.veo_event_archive_control SET enabled=false WHERE singleton");
    await assert.rejects(core.query("INSERT INTO app_private.veo_event_archives(archive_number,compressed_bytes) OVERRIDING SYSTEM VALUE VALUES(-1,100)"),e=>e.code==='55P03');
    await core.query('ROLLBACK TO archive_test');
    out.phase='reconcile';
    assert.deepEqual(await query(controls),before);
    out.phase='protection';
    if(!job.active)await core.query('SELECT cron.alter_job($1::bigint,active:=true)',[job.jobid]);
    assert((await query(idle,[SHARD_OWNER])).ok);
    if(commit){
        // The read-only RPC and optional owner guards are safe if Core rolls back.
        await owner.query('COMMIT');
        out.phase='measurement';
        let h;
        for(let i=0;i<4&&!h;i++){
            try{h=await samplePair();}catch(e){if(i===3||e.code)throw e;await sleep(2000);}
        }
        assert(h.database_bytes<350000000);
        out.phase='commit';
        await core.query('COMMIT');
        out.phase='verify';
        // row_to_json includes the session zone in each pending timestamp.
        // COMMIT clears the transaction-local zone selected in beginMaintenance.
        await core.query("BEGIN READ ONLY; SET LOCAL timezone='Asia/Manila'; SET LOCAL statement_timeout='25s'; SET LOCAL jit=off");
        assert((await query('SELECT active FROM cron.job WHERE '+storageJob)).active);
        assert.deepEqual(await query(controls),before);
        out.growth=(await query('SELECT public.veo_storage_status() h')).h.growth;
        await core.query('ROLLBACK');
    }else{
        await core.query('ROLLBACK');
        await owner.query('ROLLBACK');
    }
    out.pending=before.pending;out.errors=before.errors;out.phase=commit?'installed':'rehearsed';
}catch(e){
    out.error=e.code||e.name;out.routine=e.routine;out.position=e.position||e.internalPosition;
    out.line=e.stack?.match(/install-storage-growth\.mjs:(\d+)/)?.[1];process.exitCode=1;
}finally{
    await Promise.allSettled([core.end(),owner.end()]);
    console.log(JSON.stringify(out));
}
