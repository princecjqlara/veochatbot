// Physical recovery only. CLUSTER is transactional, so any parity failure
// discards the rewrite, including its rebuilt indexes. Supervised and paused.
import assert from 'node:assert/strict';
import {maintenanceClient,beginMaintenance} from './lib/veo-paused-maintenance.mjs';
import {digest} from './lib/database-migration-safety.mjs';
import {checkHost,historyHost} from './lib/veo-history-capacity.mjs';
import {controls,idle} from './lib/veo-calendar-handoff.mjs';
import {SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';

const db=maintenanceClient(),mode=process.argv[2],out={mode,phase:'preflight'};
const one=async(q,p)=>(await db.query(q,p)).rows[0];
const calendar=mode==='calendar';
const table=calendar?'app_private.veo_calendar_messages_compact':'public.veo_event_inbox';
const key=calendar?'veo_calendar_messages_compact_pkey':'veo_event_inbox_pkey';
async function signature(){
    const info=await one(`SELECT count(*)::int n,coalesce(sum(pg_column_size(t)+12),0)::bigint live,
        md5(string_agg(md5(row_to_json(t)::text),'' ORDER BY ${calendar?'page_id,message_id':'event_key COLLATE "C"'})) signature
        FROM ${table} t`);
    const indexes=(await db.query(`SELECT pg_get_indexdef(indexrelid) def,indisprimary,indisunique,indisready,indisvalid,indislive
        FROM pg_index WHERE indrelid=$1::regclass ORDER BY indexrelid`,[table])).rows;
    const expected=calendar?(indexes.some(i=>i.def.includes('veo_calendar_history_time'))?4:3):5;
    assert(indexes.length===expected && indexes.every(i=>i.indisready && i.indisvalid && i.indislive));
    const coverage=await one(`SELECT count(*)::int linked,
        (SELECT sum(rows_verified)::int FROM veo_routing.calendar_batches) expected,
        count(*) FILTER(WHERE history_evidence IS NULL)::int empty
        FROM app_private.veo_calendar_messages_compact WHERE history_number IS NOT NULL`);
    assert(coverage.linked>0 && coverage.linked===coverage.expected);
    return {...info,indexes,coverage,controls:await one(controls)};
}
const size=()=>one(`SELECT pg_database_size(current_database())::bigint bytes,
    pg_total_relation_size($1::regclass)::bigint allocated,pg_indexes_size($1::regclass)::bigint indexes,
    pg_relation_filenode($1::regclass) file`,[table]);
try{
    assert(['calendar','inbox'].includes(mode) && process.argv.length<=4);
    await db.connect();
    await beginMaintenance(db,[],out,{calendarTransfer:true});
    await db.query(`SET LOCAL timezone='UTC'; SET LOCAL datestyle='ISO, MDY'; SET LOCAL statement_timeout='52s';
        SET LOCAL maintenance_work_mem='8MB'; SET LOCAL max_parallel_maintenance_workers=0;
        SET LOCAL idle_in_transaction_session_timeout='90s'; SET LOCAL enable_indexscan=off`);
    assert((await one(idle,[SHARD_OWNER])).ok);
    assert((await one(`SELECT NOT EXISTS(SELECT FROM pg_replication_slots)
        AND NOT EXISTS(SELECT FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND datname=current_database()
            AND xact_start<now()-interval '30 seconds' AND backend_type='client backend') ok`)).ok);
    out.phase='snapshot';
    const before=out.before=await size();
    const state=await signature();
    out.rows=state.n;
    out.linked=state.coverage.linked;
    out.pending=state.controls.pending;
    // Reserve three full copies of the projected heap plus indexes and 100 MB.
    // Bound the replacement by the old allocation and a padded live tuple estimate.
    const projected=Math.min(Number(before.allocated),Math.ceil(Number(state.live)*1.4)+Number(before.indexes)+8388608);
    out.required=projected*3+100000000;
    const token=out.token=digest(JSON.stringify([table,before.file,state]));
    if(!process.argv[3]){
        await db.query('ROLLBACK');
        out.phase='preview';
    }else{
        assert.equal(process.argv[3],'--compact='+token);
        const host=await historyHost(false);
        assert(checkHost(host) && host.node_filesystem_avail_bytes>out.required && out.availableDisk>out.required);
        out.phase='rewrite';
        await db.query('LOCK TABLE '+table+' IN ACCESS EXCLUSIVE MODE NOWAIT');
        assert((await one(idle,[SHARD_OWNER])).ok);
        await db.query("SET LOCAL statement_timeout='180s'; SET LOCAL enable_indexscan=on");
        await db.query({text:'CLUSTER '+table+' USING '+key,query_timeout:195000});
        await db.query('ALTER TABLE '+table+' SET WITHOUT CLUSTER');
        await db.query('ANALYZE '+table);
        await db.query("SET LOCAL enable_indexscan=off; SET LOCAL statement_timeout='52s'");
        out.phase='verify';
        const after=await size();
        assert(after.file!==before.file && Number(after.allocated)<Number(before.allocated));
        const check=await signature();
        // TOAST layout and tuple padding may change. All logical values must match.
        assert.deepEqual({...check,live:state.live},state);
        await db.query('COMMIT');
        out.after=await size();
        assert(out.after.file===after.file);
        out.reclaimed=Number(before.allocated)-Number(out.after.allocated);
        out.phase='verified';
    }
}catch(e){
    out.error=e.code||e.name;out.routine=e.routine;out.position=e.position;
    out.line=e.stack?.match(/compact-calendar-history\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(out));
}
