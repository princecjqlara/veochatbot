// Supervised capacity study only. No commit option, leases, public writes or object downloads.
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {sampleArchiveHost} from './lib/veo-archive-maintenance.mjs';
import {makeShadows,verifySources,archiveBand} from './lib/veo-inbox-compaction.mjs';
import {createLayouts,packKeys,packReports,indexTags,verifyGroups,layoutSizes,probes,checkProbe} from './lib/veo-archive-layout.mjs';

const db=maintenanceClient();
db.on('error',()=>{process.exitCode=1;});
const report={passed:false,started:new Date().toISOString()};
let stage='preflight';
const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
const state=()=>one(`SELECT pg_database_size(current_database())::int AS database,
    pg_total_relation_size('app_private.veo_event_archive_keys')::int AS key_bytes,
    pg_total_relation_size('app_private.veo_history_reports')::int AS report_bytes,
    pg_relation_filenode('app_private.veo_event_archive_keys') AS keys_file,
    pg_relation_filenode('app_private.veo_history_reports') AS report_file,
    pg_relation_filenode('public.veo_event_inbox') AS inbox_file,
    current_setting('block_size')::int AS block_size,
    (pg_relation_size('public.veo_event_inbox')/8192)::int AS blocks,
    (SELECT count(*)::int FROM app_private.veo_event_archive_keys) AS keys,
    (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='staged') AS staged,
    (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='committed') AS committed,
    (SELECT count(*)::int FROM app_private.veo_history_reports) AS reports,
    (SELECT max(archive_number) FROM app_private.veo_history_reports) AS last,
    (SELECT sum(jsonb_array_length(events))::int FROM app_private.veo_history_reports) AS events,
    EXISTS(SELECT FROM pg_constraint WHERE conrelid='app_private.veo_event_archive_keys'::regclass AND contype='x') AS exact,
    count(*)::int AS rows,count(*) FILTER(WHERE status<>'done')::int AS pending,
    count(*) FILTER(WHERE status<>'done' AND last_error IS NOT NULL)::int AS failed
    FROM public.veo_event_inbox`);
async function health(){
    const h=await sampleArchiveHost();
    report.minFree=Math.min(report.minFree??report.availableDisk,h.disk_available_bytes);
    report.minMemory=Math.min(report.minMemory??report.availableMemory,h.memory_available_bytes);
    report.maxLoad=Math.max(report.maxLoad??0,h.load_1m,h.load_5m);
    assert(h.disk_available_bytes>750*1048576 && h.memory_available_bytes>80*1048576 &&
        h.load_1m<1 && h.load_5m<1);
}
async function compare(bounds,groups,keys,events){
    if(!groups){assert.equal(keys+events,0);return 0;}
    for(const sql of [packKeys,packReports])assert.equal((await db.query(sql,bounds)).rowCount,groups);
    const result=await one(verifyGroups,bounds);
    assert(result.reports_match && result.mismatches===0);
    assert.deepEqual([result.groups,result.keys,result.events],[groups,keys,events]);
    return result.reused;
}
async function measure(groups){
    await db.query(indexTags);
    await db.query(probes);
    for(const name of ['probes','replay','grouped_keys'])await db.query('ANALYZE pg_temp.'+name);
    const sizes=await one(layoutSizes);
    const timing={};
    for(const variant of ['current','packed']){
        const sql=checkProbe(variant==='packed');
        const result=await one(sql);
        assert.deepEqual(result,{n:2*Math.min(256,groups),errors:0});
        const plan=(await one('EXPLAIN (ANALYZE,FORMAT JSON,TIMING OFF) '+sql))['QUERY PLAN'][0];
        timing[variant]={count:result.n,ms:plan['Execution Time']};
        if(variant==='packed')timing.usedGin=JSON.stringify(plan).includes('replay_tags_gin');
    }
    return {sizes,timing,savings:sizes.original_keys+sizes.original_reports-sizes.packed_keys-sizes.packed_reports};
}
try{
    assert.equal(process.argv.length,2);
    await db.connect();
    await beginMaintenance(db,[],report,{repeatableRead:true});
    stage='snapshot';
    await db.query(`SET LOCAL timezone='UTC'; SET LOCAL datestyle='ISO,YMD'; SET LOCAL temp_buffers='4MB';
        SET LOCAL statement_timeout='45s'; SET LOCAL maintenance_work_mem='4MB'; SET LOCAL max_parallel_maintenance_workers=0`);
    await verifySources(db);
    const before=report.before=await state();
    assert(before.exact && !before.staged && before.reports===before.committed && before.reports>0 &&
        before.keys<50000 && before.block_size===8192 && before.blocks>0 && before.blocks<=35000 &&
        before.rows<500000 && report.availableDisk>950*1048576);
    stage='prepare';
    for(const sql of [...makeShadows.slice(1),...createLayouts])await db.query(sql);
    await db.query('SAVEPOINT existing');
    stage='existing-projection';
    await db.query('INSERT INTO pg_temp.replay SELECT * FROM app_private.veo_event_archive_keys');
    await db.query('INSERT INTO pg_temp.reports(archive_number,senders,events) SELECT archive_number,senders,app_private.veo_history_expand(archive_number,events,report_hash) FROM app_private.veo_history_reports');
    const reused=await compare([1,before.last],before.reports,before.keys,before.events);
    stage='existing-probes';
    report.existing={reused,...await measure(before.reports)};
    await db.query('ROLLBACK TO existing; RELEASE existing');
    await health();
    const counts=report.simulation={scanned:0,kept:0,moved:0,groups:0,reportable:0,reused:0};
    for(let start=0;start<before.blocks;start+=2048){
        stage='band-'+start;
        const began=performance.now();
        const row=await one(archiveBand,['('+start+',0)','('+(start+2048)+',0)',counts.groups]);
        assert(row.kept+row.moved===row.scanned && row.maxrows<=250 && row.maxbytes<=262144);
        stage='compare-'+start;
        row.reused=await compare([counts.groups+1,counts.groups+row.groups],row.groups,row.moved,row.reportable);
        for(const name of Object.keys(counts))counts[name]+=row[name];
        await delay(Math.min(8500,Math.max(1600,(performance.now()-began)*0.85)));
        if(start%4096===2048)await health();
    }
    assert.equal(counts.scanned,before.rows);
    assert(counts.kept>=before.pending && counts.groups>0);
    stage='modeled-probes';
    await health();
    report.modeled=await measure(counts.groups);
    await db.query('ROLLBACK');
    stage='postcheck';
    await db.query("BEGIN READ ONLY; SET LOCAL statement_timeout='45s'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0");
    assert((await one(`SELECT NOT EXISTS(SELECT FROM pg_class WHERE relnamespace=pg_my_temp_schema()
       AND relname IN ('replay','reports','grouped_keys','small_reports','probes')) AS clean`)).clean);
    const after=report.after=await state();
    await db.query('ROLLBACK');
    for(const k in before)if(k!=='database')assert.equal(before[k],after[k]);
    report.passed=true;
} catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    report.finished=new Date().toISOString();
    console.log(JSON.stringify(report,null,2));
}
