// Supervised, paused database only. Build more densely once, then restore the
// ordinary fill policy. A savepoint discards each non-shrinking candidate.
import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest} from './lib/database-migration-safety.mjs';
const db=maintenanceClient(), out={phase:'preflight'};
const keys=[
    'app_private.veo_calendar_messages_compact_pkey',
    'app_private.veo_calendar_compact_conversation',
    'public.veo_event_inbox_pkey',
    'veo_routing.offloaded_pkey'
];
const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
async function sizes(){
    const indexes=(await db.query(`SELECT i.indexrelid::regclass::text idx,indrelid,pg_relation_filenode(indrelid) heap,
        indisprimary,indisunique,pg_get_indexdef(indexrelid) def,pg_relation_size(indexrelid)::int bytes
        FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am am ON am.oid=c.relam
        WHERE i.indexrelid=ANY($1::regclass[]) AND indisvalid AND indisready AND indislive
        AND NOT indisreplident AND c.reloptions IS NULL AND am.amname='btree' ORDER BY i.indexrelid`,[keys])).rows;
    assert.equal(indexes.length,keys.length);
    const counts=await one(`SELECT (SELECT count(*) FROM public.veo_event_inbox) inbox,
        (SELECT count(*) FROM public.veo_event_inbox WHERE status<>'done') pending,
        (SELECT count(*) FROM veo_routing.offloaded) moved,
        (SELECT count(*) FROM app_private.veo_calendar_messages_compact) calendar`);
    return {counts,indexes};
}
try{
    assert(process.argv.length<=3);
    await db.connect();
    await beginMaintenance(db,[],out);
    assert(out.availableDisk>900*1048576);
    await db.query("SET LOCAL statement_timeout='49s';SET LOCAL maintenance_work_mem='6MB'; SET LOCAL max_parallel_maintenance_workers=0");
    await db.query('LOCK TABLE public.veo_event_inbox,app_private.veo_calendar_messages_compact,veo_routing.offloaded IN SHARE MODE NOWAIT');
    assert((await one(`SELECT NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
        AND NOT EXISTS(SELECT FROM pg_replication_slots)
        AND NOT EXISTS(SELECT FROM app_private.veo_event_archives WHERE state='staged')
        AND NOT EXISTS(SELECT FROM veo_routing.tickets) ok`)).ok);
    const before=await sizes();
    const hash=out.hash=digest(JSON.stringify([93,keys,before]));
    const commit=process.argv[2]==='--commit='+hash;
    assert(!process.argv[2]||commit);
    out.savings={};
    for(const key of keys){
        out.phase=key;
        const old=(await one("SELECT pg_relation_size($1::regclass)::int n",[key])).n;
        await db.query('SAVEPOINT pack');
        await db.query('ALTER INDEX '+key+' SET (fillfactor=93)');
        await db.query('REINDEX INDEX '+key);
        await db.query('ALTER INDEX '+key+' RESET (fillfactor)');
        const diff=old-(await one("SELECT pg_relation_size($1::regclass)::int n",[key])).n;
        if(diff<=0)await db.query('ROLLBACK TO pack');
        else out.savings[key]=diff;
        await db.query('RELEASE pack');
    }
    out.phase='check';
    const after=await sizes();
    const logical=s=>[s.counts,s.indexes.map(i=>({...i,bytes:0}))];
    assert.deepEqual(logical(before),logical(after));
    out.saved=Object.values(out.savings).reduce((n,x)=>n+x,0);
    assert.equal(out.saved,before.indexes.reduce((n,x,i)=>n+x.bytes-after.indexes[i].bytes,0));
    await db.query(commit?'COMMIT':'ROLLBACK');
    assert.deepEqual(await sizes(),commit?after:before);
    out.bytes=(await one('SELECT pg_database_size(current_database())::int n')).n;
    out.counts=after.counts;
    out.phase=commit?'committed':'preview';
}catch(e){
    out.error=e.code||e.name;
    out.line=e.stack?.match(/pack-history-indexes\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(out));
}
