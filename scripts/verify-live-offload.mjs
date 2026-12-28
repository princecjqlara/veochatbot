// Aggregate-only readback. Run between transfers.
import assert from 'node:assert/strict';
import pg from 'pg';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {secondaryClient} from './lib/veo-second-database.mjs';
import {candidateOptions} from './lib/veo-third-database.mjs';
import {readHandoffBackup} from './lib/veo-handoff-backup.mjs';
import {matchingHistoryBatches} from './lib/veo-headroom.mjs';
import {historyCodec,readShardedEvent,readHistoryBatch,SHARD_OWNER,THIRD_HISTORY_OWNER,thirdHistoryProject} from '../src/lib/veo-shard-history.mjs';
thirdHistoryProject(process.env);
const core=maintenanceClient(),second=secondaryClient(),third=new pg.Client(candidateOptions(process.env));
const all=[core,second,third],out={phase:'connect',batches:0,verified:0,readerChecks:0};
const one=async(c,q,p)=>(await c.query(q,p)).rows[0];
const access={async rpc(name,args){
    assert.equal(name,'veo_shard_record');
    return {data:(await one(core,'SELECT public.veo_shard_record($1,$2,$3) ptr',[args.p_actor,args.p_page,args.p_key])).ptr};
}};
try {
    await Promise.all(all.map(async c=>{
        await c.connect();
        await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;SET LOCAL statement_timeout='25s';SET LOCAL lock_timeout='500ms';SET LOCAL jit=off");
    }));
    assert((await one(core,"SELECT pg_try_advisory_xact_lock(hashtext('veo-online-history')) ok")).ok);
    out.phase='inventory';
    const batches=(await core.query(`SELECT b.batch,b.rows_verified n,b.backup_hash,b.page_id,b.owner_id,t.owner_id actor
        FROM veo_routing.calendar_batches b JOIN public.veo_tenants t ON t.id=b.tenant_id
        WHERE b.published_at>=timestamptz '2026-12-27 00:00:00+00' ORDER BY b.number`)).rows;
    assert(batches.length&&batches.every(b=>b.owner_id===SHARD_OWNER||b.owner_id===THIRD_HISTORY_OWNER));
    if(batches.some(b=>b.owner_id===THIRD_HISTORY_OWNER))assert(process.env.VEO_SHARD_03_READS==='true');
    const [secondary,standby]=await Promise.all([
        second.query('SELECT batch,sum(cardinality(items))::int n FROM veo_messages.history_blocks WHERE batch=ANY($1::uuid[]) GROUP BY batch',[batches.map(b=>b.batch)]),
        third.query('SELECT batch,count(*)::int n FROM veo_messages.history GROUP BY batch')
    ]);
    assert(matchingHistoryBatches(batches,secondary.rows)&&matchingHistoryBatches(batches,standby.rows));
    out.batches=batches.length;
    out.phase='calendar';
    const linked=(await core.query(`SELECT b.batch,count(*)::int n FROM app_private.veo_calendar_messages_compact c
         JOIN veo_routing.calendar_batches b ON b.number=c.history_number AND b.page_id=c.page_id
         WHERE b.batch=ANY($1::uuid[]) GROUP BY b.batch`,[batches.map(b=>b.batch)])).rows;
    assert(matchingHistoryBatches(batches,linked));
    const seen=new Set();
    for(const b of batches){
        out.phase='recovery';
        const rows=readHandoffBackup(b.backup_hash);
        assert.equal(rows.length,b.n);
        out.verified+=rows.length;
        const sample=rows[0],key=JSON.parse(sample.line).event_key;
        assert(rows.every(r=>r.pointer.batch===b.batch&&r.pointer.page===b.page_id));
        const route={...sample.pointer,owner:b.owner_id}, pair=b.page_id+':'+b.owner_id;
        if(seen.has(pair))continue;
        out.phase='readers';
        assert(await readShardedEvent(access,b.actor,b.page_id,key,AbortSignal.timeout(15000))===sample.line);
        const [message]=await readHistoryBatch([{...route,key,seq:'history:'+key}],AbortSignal.timeout(15000));
        assert(message.event.p_key===key);
        const backupIsThird=b.owner_id===SHARD_OWNER;
        const ptr={...route,owner:backupIsThird?THIRD_HISTORY_OWNER:SHARD_OWNER},codec=historyCodec(process.env,ptr.owner);
        const table=backupIsThird?'veo_messages.history':'veo_messages.history_all';
        const {sealed}=await one(backupIsThird?third:second,`SELECT sealed FROM ${table} WHERE batch=$1 AND lookup=decode($2,'hex')`,[ptr.batch,codec.lookup(ptr,key)]);
        assert(codec.open(ptr,key,sealed.toString('hex'))===sample.line);
        seen.add(pair);
        out.readerChecks++;
    }
    out.phase='controls';
    out.hosts=await Promise.all(all.map(c=>one(c,`SELECT pg_database_size(current_database()) bytes,
        (SELECT count(*)::int FROM pg_index WHERE NOT indisready OR NOT indisvalid) invalid`)));
    assert(out.hosts.every(h=>!h.invalid));
    out.totals=await one(core,`SELECT count(*)::int inbox,count(*) FILTER(WHERE status<>'done')::int pending,
        (SELECT count(*) FROM public.contacts) contacts,(SELECT count(*) FROM public.veo_orders) orders,
        (SELECT count(*) FROM public.veo_payments) payments,(SELECT count(*) FROM app_private.veo_event_archive_keys) archive,
        (SELECT count(*) FROM veo_routing.offloaded) pilot,(SELECT sum(rows_verified) FROM veo_routing.calendar_batches) linked
        FROM public.veo_event_inbox`);
    out.phase='verified';
}catch(e){out.code=e.code||e.name;out.line=e.stack?.match(/verify-live-offload.mjs:(\d+)/)?.[1];process.exitCode=1;}
finally{await Promise.allSettled(all.map(c=>c.end()));console.log(JSON.stringify(out));}
