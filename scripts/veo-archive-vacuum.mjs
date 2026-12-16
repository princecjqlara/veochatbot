// One-time standard vacuum for verified archived rows. Never rewrite the
// heap or truncate a relation. Leave no diagnostic extension installed.
import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {sampleArchiveHost} from './lib/veo-archive-maintenance.mjs';
const db=maintenanceClient();
const one=async sql=>(await db.query(sql)).rows[0];
const execute=process.argv[2]==='--reuse-pages';
const report={passed:false,execute,at:new Date().toISOString()};
let stage='preflight';
async function snapshot(){
    const data=await one(`SELECT pg_database_size(current_database())::int bytes,
        pg_table_size('public.veo_event_inbox')::int heap,
        pg_relation_filenode('public.veo_event_inbox') AS file,
        (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='staged') staged,
        (SELECT max(archive_number) FROM app_private.veo_event_archives WHERE state='committed') latest,
        (SELECT count(*)::int FROM app_private.veo_event_archive_keys) keys,
        (SELECT count(*)::int FROM app_private.veo_event_archives a LEFT JOIN app_private.veo_history_reports h USING(archive_number)
            WHERE state='committed' AND h.archive_number IS NULL) missing,
        (SELECT n_dead_tup::int FROM pg_stat_user_tables WHERE relid='public.veo_event_inbox'::regclass) dead_estimate,
        count(*)::int live,count(*) FILTER(WHERE status<>'done')::int pending,
        count(*) FILTER(WHERE status<>'done' AND last_error IS NOT NULL)::int failures
        FROM public.veo_event_inbox`);
    assert(data.file===23493 && data.latest>=206 && data.live+data.keys===444447 && !data.staged && !data.missing
        && data.pending===2082 && data.failures===120);
    await db.query('SAVEPOINT diagnostic');
    try{
        const existing=await one("SELECT extnamespace::regnamespace::text AS schema FROM pg_extension WHERE extname='pg_freespacemap'");
        if(!existing)await db.query('CREATE EXTENSION pg_freespacemap WITH SCHEMA extensions');
        const schema=existing?.schema||'extensions';
        assert(['extensions','public'].includes(schema));
        data.space=await one(`SELECT count(*)::int blocks, sum(avail)::int reusable,
          count(*) FILTER(WHERE avail>=8000)::int almost_empty,
          sum(avail) FILTER(WHERE avail>=1024)::int larger_gaps
          FROM ${schema}.pg_freespace('public.veo_event_inbox')`);
    }catch(e){
        if(!['42501','0A000','3F000'].includes(e.code))throw e;
        data.unsupported=e.code;
    }finally{
        await db.query('ROLLBACK TO diagnostic; RELEASE diagnostic');
    }
    return data;
}
try{
    assert(process.argv.length===(execute?3:2));
    await db.connect();
    await beginMaintenance(db,[],report);
    await db.query("SET LOCAL statement_timeout='30s'");
    stage='measure';
    const before=report.before=await snapshot();
    await db.query('ROLLBACK');
    if(execute){
        const host=await sampleArchiveHost();
        assert(host.memory_available_bytes>96*1048576 && host.load_1m<1 && host.load_5m<1 && host.disk_available_bytes>850*1048576);
        stage='vacuum';
        await db.query("VACUUM (SKIP_LOCKED ON,INDEX_CLEANUP ON,TRUNCATE OFF,PARALLEL 0,BUFFER_USAGE_LIMIT '1MB') public.veo_event_inbox");
        stage='verify';
        await db.query("BEGIN;SET LOCAL statement_timeout='30s';SET LOCAL jit=off;SET LOCAL max_parallel_workers_per_gather=0");
        const after=report.after=await snapshot();
        await db.query('ROLLBACK');
        for(const key of ['file','latest','keys','live','pending','failures'])assert.equal(before[key],after[key]);
        if(before.space && after.space)report.newlyReusable=after.space.reusable-before.space.reusable;
    }
    report.passed=true;
}catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
