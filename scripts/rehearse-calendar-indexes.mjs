// A supervised comparison of temporary indexes only. No live DDL or commit mode.
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {sampleArchiveHost} from './lib/veo-archive-maintenance.mjs';
import {layouts,responseFlags,compareFlags,prepareCases,queries,setTrialIndexes,trialSize} from './lib/veo-calendar-index-trial.mjs';

const db=maintenanceClient();
db.on('error',()=>{process.exitCode=1;});
const report={passed:false,started:new Date().toISOString(),layouts:{}};
let stage='preflight';
const one=async sql=>(await db.query(sql)).rows[0];
const state=()=>one(`SELECT pg_database_size(current_database())::int AS database,
    pg_total_relation_size('app_private.veo_calendar_messages_compact')::int AS calendar,
    pg_relation_size('app_private.veo_calendar_compact_conversation')::int AS conversation,
    pg_relation_filenode('app_private.veo_calendar_messages_compact') AS heap,
    pg_relation_filenode('app_private.veo_calendar_messages_compact_pkey') AS identity_file,
    pg_relation_filenode('app_private.veo_calendar_compact_conversation') AS conversation_file,
    pg_relation_filenode('app_private.veo_calendar_compact_date') AS date_file,
    (SELECT count(*)=3 AND bool_and(indisvalid AND indisready AND indislive) FROM pg_index
        WHERE indrelid='app_private.veo_calendar_messages_compact'::regclass) AS valid,
    pg_get_indexdef('app_private.veo_calendar_compact_conversation'::regclass)=
        'CREATE INDEX veo_calendar_compact_conversation ON app_private.veo_calendar_messages_compact USING btree (client_psid, outbound, occurred_at)'
        AND pg_get_indexdef('app_private.veo_calendar_compact_date'::regclass)=
        'CREATE INDEX veo_calendar_compact_date ON app_private.veo_calendar_messages_compact USING btree (page_id, occurred_at) WHERE (NOT outbound)' AS expected,
    count(*)::int AS rows,count(*) FILTER(WHERE NOT outbound)::int AS inbound,
    count(*) FILTER(WHERE manual_source)::int AS manual FROM app_private.veo_calendar_messages_compact`);
async function health(){
    const h=await sampleArchiveHost();
    report.minDisk=Math.min(report.minDisk??report.availableDisk,h.disk_available_bytes);
    report.minMemory=Math.min(report.minMemory??report.availableMemory,h.memory_available_bytes);
    report.maxLoad=Math.max(report.maxLoad??0,h.load_1m,h.load_5m);
    assert(h.disk_available_bytes>750*1048576 && h.memory_available_bytes>80*1048576 && h.load_1m<1 && h.load_5m<1);
}
async function measure(sql) {
    const times=[];
    for(let i=0;i<3;i++){
        const plan=(await one('EXPLAIN (ANALYZE,FORMAT JSON,TIMING OFF) '+sql))['QUERY PLAN'][0];
        times.push(plan['Execution Time']);
    }
    return times.sort((a,b)=>a-b)[1];
}
try {
    assert.equal(process.argv.length,2);
    await db.connect();
    await beginMaintenance(db,[],report,{repeatableRead:true});
    stage='snapshot';
    await db.query(`SET LOCAL statement_timeout='40s'; SET LOCAL maintenance_work_mem='4MB';
        SET LOCAL max_parallel_maintenance_workers=0; SET LOCAL temp_buffers='8MB'`);
    const old=report.before=await state();
    assert(old.expected && old.valid && old.calendar<160000000 && old.rows<=500000 && old.inbound>0 && report.availableDisk>950*1048576);
    stage='temporary-copy';
    const copy=await db.query(`CREATE TEMP TABLE cal_sample ON COMMIT DROP AS
        SELECT * FROM app_private.veo_calendar_messages_compact`);
    assert.equal(copy.rowCount,old.rows);
    for (const sql of prepareCases)await db.query(sql);
    const checks={};
    for(const name of Object.keys(layouts)){
        stage=name+'-build';
        await wait(2000);
        await health();
        await setTrialIndexes(db,name);
        const index=await one(trialSize);
        assert(index.valid && index.bytes>0 && index.n===layouts[name].length);
        const trial=report.layouts[name]={bytes:index.bytes,saved:old.conversation-index.bytes,medianMs:{}};
        stage=name+'-responses';
        if(name==='current'){
            const reference=await db.query('CREATE TEMP TABLE cal_expect ON COMMIT DROP AS '+responseFlags);
            assert.equal(reference.rowCount,old.inbound);
        }
        trial.flags=await one(compareFlags);
        assert(trial.flags.identical && trial.flags.inbound===old.inbound);
        await wait(2000);
        await health();
        for(const [kind,sql] of Object.entries(queries)){
            stage=name+'-'+kind;
            const result=await one(sql);
            assert(result.n>0);
            if(name==='current')checks[kind]=result;
            else assert.deepEqual(result,checks[kind]);
            trial.medianMs[kind]=await measure(sql);
        }
        await db.query('DROP INDEX pg_temp.trial_lookup_0');
        if(index.n===2)await db.query('DROP INDEX pg_temp.trial_lookup_1');
    }
    report.caseRows=Object.fromEntries(Object.entries(checks).map(([key,row])=>[key,row.n]));
    stage='rollback';
    await db.query('ROLLBACK');
    stage='live-comparison';
    await db.query("BEGIN READ ONLY; SET LOCAL statement_timeout='30s'; SET LOCAL max_parallel_workers_per_gather=0");
    assert((await one(`SELECT NOT EXISTS(SELECT FROM pg_class WHERE relnamespace=pg_my_temp_schema()
        AND relname IN ('cal_sample','cal_expect','cal_focus','cal_customers','cal_heavy')) AS clean`)).clean);
    const after=report.after=await state();
    await db.query('ROLLBACK');
    for(const field in old)if(field!=='database')assert.equal(after[field],old[field]);
    report.passed=true;
} catch(e) {
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    report.finished=new Date().toISOString();
    console.log(JSON.stringify(report,null,2));
}
