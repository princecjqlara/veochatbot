// Offline operation only. Rewriting the inbox requires a brief exclusive lock.
// A preview only packs temporary data. A commit requires the same logical rows,
// index definitions, relation file, and completed history handoff.
import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest} from './lib/database-migration-safety.mjs';
import {sampleArchiveHost} from './lib/veo-archive-maintenance.mjs';

const db=maintenanceClient(), out={phase:'preflight'};
const one=async(sql,p)=>(await db.query(sql,p)).rows[0];
const settings=`SET statement_timeout='52s'; SET lock_timeout='500ms'; SET timezone='UTC';
 SET datestyle='ISO, MDY'; SET jit=off; SET maintenance_work_mem='8MB'; SET work_mem='2MB';
 SET max_parallel_workers_per_gather=0; SET max_parallel_maintenance_workers=0`;
async function snapshot(){
    const state=await one(`SELECT pg_database_size(current_database())::int bytes,
        pg_total_relation_size('public.veo_event_inbox')::int inbox,
        pg_table_size('public.veo_event_inbox')::int heap,
        pg_relation_size('public.veo_event_inbox_pkey')::int primary_bytes,
        pg_relation_filenode('public.veo_event_inbox') file,
        (pg_relation_size('public.veo_event_inbox')/8192)::int blocks,
        (SELECT count(*)::int FROM veo_routing.offloaded) owner_rows,
        (SELECT count(*)::int FROM app_private.veo_event_archive_keys) archive_keys,
        (SELECT md5(string_agg(pg_get_indexdef(indexrelid),',' ORDER BY indexrelid))
         FROM pg_index WHERE indrelid='public.veo_event_inbox'::regclass AND indisready AND indisvalid AND indislive HAVING count(*)=5) indexes,
        count(*)::int total,count(*) FILTER(WHERE status<>'done')::int pending,
        count(*) FILTER(WHERE status<>'done' AND last_error IS NOT NULL)::int errors,
        count(*) FILTER(WHERE status NOT IN ('done','queued') OR lease_until IS NOT NULL)::int busy,
        md5(string_agg(md5(row_to_json(i)::text),'' ORDER BY i.event_key COLLATE "C")) signature
        FROM public.veo_event_inbox i`);
    assert(state.indexes && !state.busy && state.owner_rows>0 && state.blocks<40000);
    assert((await one(`SELECT current_setting('block_size')='8192'
        AND NOT EXISTS(SELECT FROM app_private.veo_event_archives WHERE state='staged')
        AND NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
        AND NOT EXISTS(SELECT FROM veo_routing.tickets)
        AND NOT EXISTS(SELECT FROM veo_routing.offloaded o JOIN public.veo_event_inbox i USING(event_key))
        AND (SELECT count(*) FROM veo_routing.offloaded)=(SELECT sum(rows_verified) FROM veo_routing.history)
        AND NOT EXISTS(SELECT FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND datname=current_database()
            AND xact_start<now()-interval '30 seconds' AND backend_type='client backend') ok`)).ok);
    return state;
}
async function forecast(state){
    await db.query('SAVEPOINT estimate;CREATE TEMP TABLE k ON COMMIT DROP AS SELECT event_key FROM public.veo_event_inbox;ALTER TABLE pg_temp.k ADD PRIMARY KEY(event_key)');
    const key=(await one("SELECT pg_indexes_size('pg_temp.k')::int n")).n;
    await db.query('ROLLBACK TO estimate; RELEASE estimate');
    let heap=0,rows=0;
    for(let b=0;b<state.blocks;b+=2048){
        await db.query('SAVEPOINT segment;CREATE TEMP TABLE packed (LIKE public.veo_event_inbox INCLUDING STORAGE INCLUDING COMPRESSION) ON COMMIT DROP');
        rows+=(await db.query('INSERT INTO pg_temp.packed SELECT * FROM public.veo_event_inbox WHERE ctid>=$1::tid AND ctid<$2::tid',
            ['('+b+',0)','('+(b+2048)+',0)'])).rowCount;
        heap+=(await one("SELECT pg_table_size('pg_temp.packed')::int n")).n;
        await db.query('ROLLBACK TO segment; RELEASE segment');
    }
    assert.equal(rows,state.total);
    return state.heap+state.primary_bytes-heap-key;
}
function fingerprint(s){
    return digest(JSON.stringify([s.signature,s.indexes,s.file,s.owner_rows,s.archive_keys,s.total,s.pending,s.errors]));
}
try{
    await db.connect();
    await beginMaintenance(db,[],out);
    await db.query(settings);
    out.phase='before';
    const before=out.before=await snapshot();
    assert(out.availableDisk>before.inbox*3+100000000);
    const token=fingerprint(before);
    if(process.argv.length===2){
        out.phase='forecast';
        out.estimatedSavings=await forecast(before);
        await db.query('ROLLBACK');
        if(out.estimatedSavings>1048576)out.token=token;
        out.phase='preview';
    }else{
        assert(process.argv.length===3 && process.argv[2]==='--compact='+token);
        out.phase='capacity';
        const h=await sampleArchiveHost();
        assert(h.memory_available_bytes>=120*1048576 && h.disk_available_bytes>before.inbox*3+100000000
            && h.load_1m<1 && h.load_5m<1);
        // Preserve the maintenance exclusion across the autocommit operation.
        const {pid}=await one(`SELECT pg_backend_pid() pid,
            pg_advisory_lock(hashtextextended('veo-heavy-background-capacity',0)),
            pg_advisory_lock(hashtext('veobot_project_schema_install'))`);
        await db.query('COMMIT');
        assert.equal((await one('SELECT pg_backend_pid() pid')).pid,pid);
        out.phase='compact';
        await db.query("SET statement_timeout='180s'; SET lock_timeout='500ms'; SET maintenance_work_mem='8MB'; SET max_parallel_maintenance_workers=0");
        await db.query({text:'VACUUM (FULL, ANALYZE) public.veo_event_inbox',query_timeout:195000});
        await db.query(settings);
        out.phase='verify';
        const after=out.after=await snapshot();
        for(const k of ['signature','indexes','owner_rows','archive_keys','total','pending','errors'])
            assert.equal(before[k],after[k]);
        assert.notEqual(before.file,after.file);
        out.reclaimed=before.inbox-after.inbox;
        out.phase='verified';
    }
}catch(e){
    out.error=e.code||e.name;
    out.routine=e.routine;
    out.line=e.stack?.match(/compact-offloaded-inbox\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
}finally{
    await db.query('ROLLBACK').catch(()=>{});
    await db.query('SELECT pg_advisory_unlock_all()').catch(()=>{});
    await db.end().catch(()=>{});
    console.log(JSON.stringify(out));
}
