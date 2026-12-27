// Supervised only. Never called by the automatic worker. Acquire an idle inbox
// immediately or stop. No DELETE, payload conversion, queue claim or live replay.
import assert from 'node:assert/strict';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {canRelieve,checkIdle} from './lib/veo-live-offload.mjs';
import {SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';
const db=maintenanceClient();
const one=async(q,p)=>(await db.query(q,p)).rows[0];
const bytes=async()=>Number((await one("SELECT pg_total_relation_size('public.veo_event_inbox') b")).b);
const signature=`SELECT count(*)::int n,count(*) FILTER (WHERE status<>'done')::int pending,
 sha256(convert_to(string_agg(encode(sha256(convert_to(row_to_json(t)::text,'UTF8')),'hex'),'' ORDER BY event_key COLLATE "C"),'UTF8')) proof,
 (SELECT jsonb_agg(pg_get_indexdef(indexrelid) ORDER BY indexrelid) FROM pg_index
  WHERE indrelid='public.veo_event_inbox'::regclass AND indisvalid AND indisready AND indislive) indexes
 FROM public.veo_event_inbox t`;
let phase='health';
try{
    assert(process.argv.length===2||process.argv.length===3&&process.argv[2]==='--apply');
    await db.connect();
    assert((await one("SELECT pg_try_advisory_lock(hashtext('veo-online-history')) ok")).ok);
    const {s}=await one('SELECT public.veo_storage_status() s');
    assert(canRelieve(s)&&s.disk_available_bytes>1000000000);
    await db.query(`BEGIN; SET LOCAL lock_timeout='300ms'; SET LOCAL statement_timeout='8s'; SET LOCAL maintenance_work_mem='12MB';
       SET LOCAL max_parallel_maintenance_workers=0; SET LOCAL jit=off; SET LOCAL timezone='UTC'; SET LOCAL idle_in_transaction_session_timeout='6s'`);
    assert((await one(checkIdle,[SHARD_OWNER])).ok);
    const before=await bytes();
    const {live,n}=await one("SELECT sum(pg_column_size(t)+16)::int live,count(*)::int n FROM public.veo_event_inbox t");
    console.log({before,live,n});
    if(process.argv[2]==='--apply'){
        assert(n>0&&n<=32000&&live*2<before);
        phase='lock';
        await db.query(`SET LOCAL transaction_timeout='10s';
            LOCK TABLE public.veo_event_inbox IN ACCESS EXCLUSIVE MODE NOWAIT`);
        phase='signature';
        const original=await one(signature);
        assert(original.indexes.length===5&&original.n===n);
        phase='pack';
        await db.query('CLUSTER public.veo_event_inbox USING veo_event_inbox_pkey;ALTER TABLE public.veo_event_inbox SET WITHOUT CLUSTER');
        phase='parity';
        assert.deepEqual(await one(signature),original);
        const after=await bytes();
        assert(after<before);
        await db.query('COMMIT');
        phase='verify';
        await db.query('ANALYZE public.veo_event_inbox');
        console.log({after,saved:before-after,pending:original.pending,...await one('SELECT pg_database_size(current_database()) bytes')});
    }else await db.query('ROLLBACK');
}catch(e){
    console.error({phase,code:e.code||e.name,line:e.stack?.match(/reclaim-offloaded-inbox.mjs:(\d+)/)?.[1]});
    process.exitCode=1;
}finally{await db.end();}
