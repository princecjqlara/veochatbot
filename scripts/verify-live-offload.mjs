// Aggregate-only readback. Run between transfers.
import assert from 'node:assert/strict';
import pg from 'pg';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {secondaryClient} from './lib/veo-second-database.mjs';
import {candidateOptions} from './lib/veo-third-database.mjs';
import {readHandoffBackup} from './lib/veo-handoff-backup.mjs';
import {matchingHistoryBatches} from './lib/veo-headroom.mjs';
import {historyDirectory,expectedHistory} from './lib/veo-history-directory.mjs';
import {historyCodec,readShardedEvent,readHistoryBatch,SHARD_OWNER,THIRD_HISTORY_OWNER,thirdHistoryProject} from '../src/lib/veo-shard-history.mjs';
thirdHistoryProject(process.env);
const core=maintenanceClient(),second=secondaryClient(),third=new pg.Client(candidateOptions(process.env));
const all=[core,second,third],out={phase:'connect',batches:0,verified:0,readerChecks:0,exportChecks:0,mirrorChecks:0};
const one=async(c,q,p)=>(await c.query(q,p)).rows[0];
const access={async rpc(name,args){
    assert.equal(name,'veo_shard_record');
    return {data:(await one(core,'SELECT public.veo_shard_record($1,$2,$3) ptr',[args.p_actor,args.p_page,args.p_key])).ptr};
}};
async function checkSample(b,rows,owner){
    // A split retains the original immutable backup. Ask Core for a key
    // routed to this owner instead of trusting a pre-migration pointer.
    let sample;
    if(b.split){
        const keys=rows.map(row=>JSON.parse(row.line).event_key);
        const found=await one(core,`SELECT pos::int FROM unnest($3::text[]) WITH ORDINALITY AS s(key,pos)
            WHERE public.veo_shard_record($1,$2,s.key)->>'owner'=$4 LIMIT 1`,[b.actor,b.page_id,keys,owner]);
        assert(found);
        sample=rows[found.pos-1];
    }else sample=rows[0];
    const row=JSON.parse(sample.line),key=row.event_key;
    const {data:route}=await access.rpc('veo_shard_record',{p_actor:b.actor,p_page:b.page_id,p_key:key});
    assert(route?.owner===owner&&route.batch===b.batch&&route.tenant===b.tenant_id&&route.page===b.page_id
        && route.digest===sample.pointer.digest);
    assert(await readShardedEvent(access,b.actor,b.page_id,key,AbortSignal.timeout(15000))===sample.line);
    // Empty legacy payloads retain exact replay evidence but have no message to export.
    if(row.payload?.entry?.[0]?.id){
        const [message]=await readHistoryBatch([{...route,key,seq:'history:'+key}],AbortSignal.timeout(15000));
        assert(message.event.p_key===key);
        out.exportChecks++;
    }else assert.deepEqual(row.payload,{});
    out.readerChecks++;
    if(!b.mirrored)return;
    const backupIsThird=owner===SHARD_OWNER;
    const ptr={...route,owner:backupIsThird?THIRD_HISTORY_OWNER:SHARD_OWNER},codec=historyCodec(process.env,ptr.owner);
    const table=backupIsThird?'veo_messages.history':'veo_messages.history_all';
    const {sealed}=await one(backupIsThird?third:second,`SELECT sealed FROM ${table} WHERE batch=$1 AND lookup=decode($2,'hex')`,[ptr.batch,codec.lookup(ptr,key)]);
    assert(codec.open(ptr,key,sealed.toString('hex'))===sample.line);
    out.mirrorChecks++;
}
try {
    await Promise.all(all.map(async c=>{
        await c.connect();
        await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;SET LOCAL statement_timeout='25s';SET LOCAL lock_timeout='500ms';SET LOCAL jit=off");
    }));
    assert((await one(core,"SELECT pg_try_advisory_xact_lock(hashtext('veo-online-history')) ok")).ok);
    out.phase='inventory';
    const batches=await historyDirectory(core);
    assert(batches.length&&batches.every(b=>b.owner_id===SHARD_OWNER||b.owner_id===THIRD_HISTORY_OWNER));
    if(batches.some(b=>b.owner_id===THIRD_HISTORY_OWNER||b.split&&b.third_count))assert(process.env.VEO_SHARD_03_READS==='true');
    const pilots=(await core.query('SELECT DISTINCT batch FROM veo_routing.history')).rows.map(r=>r.batch);
    assert(!batches.some(b=>pilots.includes(b.batch)));
    const [secondary,standby]=await Promise.all([
        second.query(`SELECT batch,sum(n)::int n FROM (
            SELECT batch,cardinality(items) n FROM veo_messages.history_blocks
            UNION ALL SELECT batch,1 FROM veo_messages.history
            ) records WHERE NOT (batch=ANY($1::uuid[])) GROUP BY batch`,[pilots]),
        third.query('SELECT batch,count(*)::int n FROM veo_messages.history GROUP BY batch')
    ]);
    assert(matchingHistoryBatches(expectedHistory(batches,'second_count'),secondary.rows));
    assert(matchingHistoryBatches(expectedHistory(batches,'third_count'),standby.rows));
    out.batches=batches.length;
    out.split=batches.filter(b=>b.split).length;
    out.mirrored=batches.filter(b=>b.mirrored).length;
    out.rowsByHost=[secondary,standby].map(result=>result.rows.reduce((total,r)=>total+r.n,0));
    out.phase='calendar';
    const linked=(await core.query(`SELECT b.batch,count(*)::int n FROM app_private.veo_calendar_messages_compact c
         JOIN veo_routing.calendar_batches b ON b.number=c.history_number AND b.page_id=c.page_id
         WHERE b.batch=ANY($1::uuid[]) GROUP BY b.batch`,[batches.map(b=>b.batch)])).rows;
    assert(matchingHistoryBatches(batches,linked));
    const seen=new Set();
    for(const b of batches){
        if(!b.recent&&!b.split)continue;
        out.phase='recovery';
        const rows=readHandoffBackup(b.backup_hash);
        assert.equal(rows.length,b.n);
        out.verified+=rows.length;
        assert(rows.every(r=>r.pointer.batch===b.batch&&r.pointer.page===b.page_id&&r.pointer.tenant===b.tenant_id
            && r.pointer.owner===b.owner_id));
        out.phase='readers';
        const owners=b.split?[b.second_count&&SHARD_OWNER,b.third_count&&THIRD_HISTORY_OWNER].filter(Boolean):[b.owner_id];
        for(const owner of owners){
            const pair=[b.page_id,owner,b.split,b.mirrored].join(':');
            if(seen.has(pair))continue;
            await checkSample(b,rows,owner);
            seen.add(pair);
        }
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
