// Supervised maintenance on the paused restored project. Retain every
// definition, roll back any rebuild that did not actually shrink the index.
import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest} from './lib/database-migration-safety.mjs';

const db=maintenanceClient();
const token=process.argv[2];
const archived=process.argv.at(-1)==='--after-archive';
const committing=!!token && token!=='--after-archive';
const report={passed:false,commit:committing,afterArchive:archived,started:new Date().toISOString()};
let stage='preflight';
const one=async sql=>(await db.query(sql)).rows[0];
const state=async()=>{
    const data=await one(`SELECT pg_database_size(current_database())::int bytes,
      pg_total_relation_size('public.veo_event_inbox')::int inbox,
      pg_indexes_size('public.veo_event_inbox')::int index_bytes,
      pg_relation_filenode('public.veo_event_inbox') heap,
      (SELECT count(*)::int FROM app_private.veo_event_archive_keys) archived,
      (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='staged') staged,
      (SELECT count(*)::int FROM app_private.veo_event_archives a LEFT JOIN app_private.veo_history_reports h USING(archive_number)
          WHERE a.state='committed' AND h.archive_number IS NULL) missing_reports,
      count(*)::int total,count(*) FILTER(WHERE status<>'done')::int pending,
      count(*) FILTER(WHERE last_error IS NOT NULL AND status<>'done')::int errors,
      count(*) FILTER(WHERE status NOT IN ('done','queued') OR lease_until IS NOT NULL)::int busy
      FROM public.veo_event_inbox`);
    const indexes=(await db.query(`SELECT c.relname AS name,pg_relation_size(c.oid)::int bytes,
        md5(pg_get_indexdef(c.oid)) def,indisready AND indisvalid AND indislive ok
        FROM pg_index JOIN pg_class c ON c.oid=indexrelid
        WHERE indrelid='public.veo_event_inbox'::regclass ORDER BY c.relname`)).rows;
    assert(indexes.length===5 && indexes.every(i=>i.ok));
    data.indexes=Object.fromEntries(indexes.map(i=>[i.name,i.bytes]));
    data.signature=digest(JSON.stringify(indexes.map(i=>[i.name,i.def])));
    assert(data.heap===23493 && data.errors===120 && !data.busy && !data.staged && !data.missing_reports);
    if(archived){
        assert(data.archived>=26660 && data.total+data.archived===444447 && data.pending===2082);
    }else assert(data.total===419787 && data.pending<=49545);
    return data;
};
const options="SET LOCAL statement_timeout='50s'; SET LOCAL maintenance_work_mem='4MB'; SET LOCAL max_parallel_maintenance_workers=0; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL jit=off";
try{
    assert(process.argv.length===2+Number(archived)+Number(committing));
    if(committing)assert(/^--commit=[a-f0-9]{64}$/.test(token));
    await db.connect();
    await beginMaintenance(db,[],report);
    if(archived)assert(report.availableDisk>=900*1048576);
    await db.query(options);
    await db.query("LOCK TABLE public.veo_event_inbox IN SHARE MODE NOWAIT");
    const before=report.before=await state();
    // Rebuild only in the paused, shrinking archive phase. Leave 7% leaf
    // headroom on this build, restoring the original options immediately.
    if(archived){
        const ok=await one(`SELECT c.reloptions IS NULL AND i.indisprimary AND i.indisunique
            AND pg_get_indexdef(c.oid)='CREATE UNIQUE INDEX veo_event_inbox_pkey ON public.veo_event_inbox USING btree (event_key)'
            AND NOT EXISTS(SELECT FROM pg_replication_slots) AS ok FROM pg_class c
            JOIN pg_index i ON i.indexrelid=c.oid WHERE c.oid='public.veo_event_inbox_pkey'::regclass`);
        assert(ok.ok);
        report.rebuildFill=93;
    }
    report.fingerprint=digest(JSON.stringify([report.rebuildFill,before.heap,before.total,before.pending,before.signature,before.indexes]));
    if(committing)assert.equal(token,'--commit='+report.fingerprint);
    report.saved={};
    for(const [name,minimum] of Object.entries(archived?{veo_event_profile_sources:0,veo_event_inbox_pkey:0}:{veo_events_conversation_pending:0,veo_pending_by_time:0,
        veo_event_profile_sources:1753088,veo_event_inbox_pkey:64069632})){
        assert(Object.hasOwn(before.indexes,name));
        if(before.indexes[name]<=minimum)continue;
        stage=name;
        await db.query('SAVEPOINT rebuild');
        const primary=archived && name==='veo_event_inbox_pkey';
        if(primary)await db.query('ALTER INDEX public.veo_event_inbox_pkey SET (fillfactor=93)');
        await db.query('REINDEX INDEX public.'+name);
        if(primary)await db.query('ALTER INDEX public.veo_event_inbox_pkey RESET (fillfactor)');
        const diff=before.indexes[name]-(await one("SELECT pg_relation_size('public."+name+"')::int bytes")).bytes;
        if(diff<=0)await db.query('ROLLBACK TO SAVEPOINT rebuild');
        else report.saved[name]=diff;
        await db.query('RELEASE SAVEPOINT rebuild');
    }
    stage='validate';
    const trial=report.trial=await state();
    for(const k of ['heap','total','pending','signature','errors'])assert.equal(before[k],trial[k]);
    const delta=Object.values(report.saved).reduce((s,b)=>s+b,0);
    // pg_relation_size returns the main fork. A rebuild may also free
    // index free-space maps. Require both independent totals to agree.
    if(archived)assert(report.saved.veo_event_inbox_pkey>=1000000);
    assert(delta>0 && before.index_bytes-trial.index_bytes>=delta);
    assert.equal(before.inbox-trial.inbox,before.index_bytes-trial.index_bytes);
    await db.query(committing?'COMMIT':'ROLLBACK');
    stage='verify';
    await db.query("BEGIN READ ONLY;"+options);
    const after=report.after=await state();
    await db.query('ROLLBACK');
    for(const k of Object.keys(before))if(k!=='bytes')assert.deepEqual(after[k],(committing?trial:before)[k]);
    report.passed=true;
}catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED'};
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
