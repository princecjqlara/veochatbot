// Aggregate-only inventory of the three databases. No worker leases or writes.
import pg from 'pg';
import {candidateOptions} from './lib/veo-third-database.mjs';
import {historyDirectory,expectedHistory} from './lib/veo-history-directory.mjs';
import assert from 'node:assert/strict';
import {maintenanceClient,storageJob} from './lib/veo-paused-maintenance.mjs';
import {ownerHistoryLayout,secondaryClient} from './lib/veo-second-database.mjs';
import {historyHost,checkHost,placementTarget} from './lib/veo-history-capacity.mjs';
import {storageGate,matchingHistoryBatches} from './lib/veo-headroom.mjs';
import {SHARD_OWNER,THIRD_HISTORY_OWNER} from '../src/lib/veo-shard-history.mjs';
import {controls} from './lib/veo-calendar-handoff.mjs';
import {readStandbyCapacity} from '../src/lib/veo-owner-capacity.mjs';
import {standbyScenario} from './lib/veo-standby-capacity.mjs';

// 31 active retained days from the 2026-12-15 pre-transfer --growth run.
// Moving records out of the inbox biases a new retained-only sample downward.
// Stress each project independently. This is not a prediction of future mix.
const stressBytes=28687258;
const db=maintenanceClient(),owner=secondaryClient();
let third;
const report={measuredAt:new Date().toISOString(),stressBytes,placementTarget};
const one=async(c,q,p)=>(await c.query(q,p)).rows[0];
async function measure(c,remote){
    await c.connect();
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL jit=off; SET LOCAL statement_timeout='35s'; SET LOCAL timezone='UTC'; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL work_mem='2MB'");
    const sample=await historyHost(remote);
    const bytes=Number((await one(c,'SELECT pg_database_size(current_database()) bytes')).bytes);
    assert(Number.isSafeInteger(bytes)&&bytes>0);
    const gate=storageGate(bytes);
    const days=Math.max(0,Math.floor((gate.optionalWorkRemainingBytes-1)/stressBytes));
    return {bytes,...gate,belowTarget:bytes<placementTarget,fullStressDaysBelowPause:days,
        maxDailyGrowthForWeek:Math.max(0,Math.floor((gate.optionalWorkRemainingBytes-1)/7)),
        weeklyStressBytes:bytes+7*stressBytes,maintenanceResources:checkHost(sample),sample};
}
try{
    [report.core,report.owner]=await Promise.all([measure(db,false),measure(owner,true)]);
    if((await one(db,"SELECT to_regclass('app_private.veo_growth_samples') IS NOT NULL ok")).ok){
        const {state,gate}=await one(db,'SELECT public.veo_storage_status() state, public.veo_event_archive_readiness() gate');
        report.protection={upkeepFresh:state.maintenance_healthy,maintenanceAt:state.maintenance_at,
            coreDiskFresh:state.metrics_fresh,ownerFresh:state.growth?.owner_fresh,ownerCheckedAt:state.growth?.owner_checked_at,
            importsPaused:state.growth?.pause_imports,archiveGate:gate};
        for(const [index,host] of [report.core,report.owner].entries()){
            const {risk}=await one(db,'SELECT app_private.veo_growth_estimate($1,$2) risk',[index+1,host.bytes]);
            assert(risk.stress_daily_bytes>=stressBytes);
            host.growth=risk;
            host.fullStressDaysBelowPause=risk.full_days;
            host.weeklyStressBytes=host.bytes+7*risk.stress_daily_bytes;
            host.weeklyReductionRequired=Math.max(0,host.weeklyStressBytes-host.optionalWorkLimitBytes+1);
        }
    }
    const source=await one(db,`SELECT count(*)::int inbox,
        (SELECT count(*)::int FROM veo_routing.offloaded) pilot,
        (SELECT coalesce(sum(rows_verified),0)::int FROM veo_routing.history) pilot_directory,
        (SELECT count(*)::int FROM app_private.veo_event_archive_keys) archive,
        (SELECT count(*)::int FROM app_private.veo_calendar_messages_compact WHERE history_number IS NOT NULL) linked,
        (SELECT count(*)::int FROM app_private.veo_calendar_messages_compact WHERE history_number IS NOT NULL AND history_evidence IS NULL) cleared,
        (SELECT coalesce(sum(rows_verified),0)::int FROM veo_routing.calendar_batches WHERE owner_id IN ($1,$2)) directory,
        (SELECT coalesce(sum(rows_verified),0)::int FROM veo_routing.calendar_batches WHERE owner_id=$2) third_primary,
        (SELECT count(*)::int FROM veo_routing.pages WHERE route_writes) routing_pages,
        (SELECT count(*)::int FROM cron.job WHERE active) active_jobs,
        (SELECT count(*)::int FROM cron.job WHERE active AND (${storageJob})) storage_jobs,
        (SELECT count(*)::int FROM pg_index WHERE NOT indisvalid OR NOT indisready) invalid_indexes,
        pg_total_relation_size('public.veo_event_inbox') inbox_bytes,
        pg_total_relation_size('app_private.veo_calendar_messages_compact') calendar_bytes
        FROM public.veo_event_inbox`,[SHARD_OWNER,THIRD_HISTORY_OWNER]);
    if(source.third_primary)assert.equal(process.env.VEO_SHARD_03_READS,'true');
    const layout=await ownerHistoryLayout(owner);
    const actual=await one(owner,`SELECT ${layout.bytes} history_bytes,
        (SELECT count(*)::int FROM pg_index WHERE NOT indisvalid OR NOT indisready) owner_invalid_indexes,
        EXISTS(SELECT FROM veo_messages.identity WHERE id=$1) identity_verified`,[SHARD_OWNER]);
    assert(actual.identity_verified);
    const calendar=await historyDirectory(db);
    source.third_primary=calendar.reduce((n,b)=>n+(b.mirrored&&b.owner_id===SHARD_OWNER?0:b.third_count),0);
    source.mirrors=calendar.reduce((n,b)=>n+(b.mirrored?b.n:0),0);
    const directory=(await db.query(`SELECT h.batch,sum(h.rows_verified)::int n
        FROM veo_routing.history h JOIN veo_routing.lanes l ON l.id=h.lane_id
        WHERE l.owner_id=$1 GROUP BY h.batch`,[SHARD_OWNER])).rows;
    directory.push(...expectedHistory(calendar,'second_count'));
    const stored=(await owner.query(`SELECT batch,count(*)::int n FROM ${layout.records} GROUP BY batch`)).rows;
    actual.stored=stored.reduce((sum,row)=>sum+row.n,0);
    report.historyBatches={expected:directory.length,stored:stored.length,matched:matchingHistoryBatches(directory,stored)};
    const expected=expectedHistory(calendar,'third_count');
    let other=[];
    if(expected.length||process.env.VEO_SHARD_03_READS==='true'){
        third=new pg.Client(candidateOptions(process.env));
        await third.connect();
        await third.query("BEGIN READ ONLY;SET LOCAL statement_timeout='12s'");
        assert((await one(third,`SELECT (SELECT id FROM veo_messages.identity)=$1
            AND NOT EXISTS(SELECT FROM pg_index WHERE NOT indisvalid OR NOT indisready) ok`,[THIRD_HISTORY_OWNER])).ok);
        other=(await third.query('SELECT batch,count(*)::int n FROM veo_messages.history GROUP BY batch')).rows;
    }
    report.thirdBatches={expected:expected.length,stored:other.length,matched:matchingHistoryBatches(expected,other)};
    actual.third_stored=other.reduce((n,b)=>n+b.n,0);
    report.counts={...source,...actual,total:source.inbox+source.archive+source.pilot+source.linked};
    report.controls=await one(db,controls);
    delete report.controls.pending_signature;
    const mismatch=await one(db,`WITH counts AS (SELECT history_number,count(*) n
       FROM app_private.veo_calendar_messages_compact WHERE history_number IS NOT NULL GROUP BY 1)
       SELECT count(*)::int n FROM veo_routing.calendar_batches b LEFT JOIN counts c ON b.number=c.history_number
       WHERE b.rows_verified IS DISTINCT FROM c.n`);
    report.countsReconciled=report.historyBatches.matched && source.pilot===source.pilot_directory && source.linked===source.directory &&
       report.thirdBatches.matched && source.pilot+source.linked+source.mirrors===actual.stored+actual.third_stored && mismatch.n===0;
    report.bothBelowTarget=report.core.belowTarget&&report.owner.belowTarget;
    report.weeklyStressFits=[report.core,report.owner].every(p=>p.fullStressDaysBelowPause>=7);
    if(process.env.VEO_SHARD_03_READS==='true'){
        const sample=await readStandbyCapacity();
        const bytes=sample.database_bytes,gate=storageGate(bytes);
        report.third={bytes,...gate,belowTarget:bytes<placementTarget,
            diskPressure:sample.disk_available_bytes<=Math.max(512*1048576,sample.disk_size_bytes*0.3),
            weeklyStressFits:gate.optionalWorkRemainingBytes>7*stressBytes};
        if(report.third.diskPressure||!report.third.belowTarget||!report.third.weeklyStressFits)process.exitCode=2;
    }else if(process.argv.includes('--include-standby')){
        assert.equal(process.env.VEO_SHARD_03_READS,'false');
        report.standby=standbyScenario([report.core,report.owner],await readStandbyCapacity(),stressBytes);
        if(report.standby.diskPressure || report.standby.shortfallAtEqualSizeBytes>0)process.exitCode=2;
    }
    if(!report.protection?.upkeepFresh || !report.protection.ownerFresh || !report.protection.coreDiskFresh ||
        report.protection.importsPaused!==false || source.storage_jobs!==1 || !report.countsReconciled ||
        source.invalid_indexes || actual.owner_invalid_indexes || !report.bothBelowTarget ||
        !report.weeklyStressFits || !report.core.maintenanceResources || !report.owner.maintenanceResources)process.exitCode=2;
}catch(e){
    report.error=e.code||e.name;
    process.exitCode=1;
}finally{
    await Promise.allSettled([db.end(),owner.end(),third?.end()]);
    console.log(JSON.stringify(report,null,2));
}
