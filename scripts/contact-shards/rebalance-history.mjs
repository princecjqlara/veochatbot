// Only the 126 verified dual-copy batches at the 2026-12-28 cutover.
// plan never writes. publish changes only the read directory. prune deletes
// only redundant ciphertexts after a separate verification and reader grace.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import pg from 'pg';
import {maintenanceClient} from '../lib/veo-paused-maintenance.mjs';
import {secondaryClient} from '../lib/veo-second-database.mjs';
import {candidateOptions} from '../lib/veo-third-database.mjs';
import {RESTORED_PROJECT} from '../lib/veo-restored-baseline.mjs';
import {readHandoffBackup} from '../lib/veo-handoff-backup.mjs';
import {verifyShardKeyBackup} from '../lib/veo-local-recovery.mjs';
import {canRelieve,checkIdle} from '../lib/veo-live-offload.mjs';
import {readOwnerCapacity,readStandbyCapacity} from '../../src/lib/veo-owner-capacity.mjs';
import {historyCodec,readShardedEvent,readHistoryBatch,fetchSealed,thirdHistoryProject} from '../../src/lib/veo-shard-history.mjs';
import {owners,reconcileBackup,proveRemote} from './rebalance-checks.mjs';

const env=process.env,mode=process.argv[2]||'plan';
const publish=mode==='publish',prune=mode==='prune',write=publish||prune;
const core=maintenanceClient(),stores=[secondaryClient(),new pg.Client({...candidateOptions(env),query_timeout:60000})];
const dbs=[core,...stores],codecs=owners.map(id=>historyCodec(env,id));
const out={mode,phase:'preflight',checked:0,verified:[0,0],assigned:[0,0],redundant:[0,0],readerChecks:0};
const one=async(c,q,p)=>(await c.query(q,p)).rows[0];
const proofs=owners.map(()=>({drop:[],keep:[]}));
const placements=[],samples=new Map();
const inventory=`SELECT b.number,b.batch,b.owner_id,b.page_id,b.tenant_id,t.owner_id actor,
 b.backup_hash,b.rows_verified n,h.number IS NOT NULL published,h.second_count,h.third_count,
 h.published_at<clock_timestamp()-interval '5 minutes' settled
 FROM veo_routing.calendar_batches b CROSS JOIN veo_routing.history_window w
 JOIN public.veo_tenants t ON t.id=b.tenant_id LEFT JOIN veo_routing.history_placement h ON h.number=b.number
 WHERE b.published_at>=timestamptz '2026-12-27 00:00:00+00' AND b.number<=w.last_number
 ORDER BY b.number`;
const table=['veo_messages.history_blocks','veo_messages.history'];
const access={async rpc(name,args){
    assert.equal(name,'veo_shard_record');
    return {data:(await one(core,'SELECT public.veo_shard_record($1,$2,$3) ptr',[args.p_actor,args.p_page,args.p_key])).ptr};
}};
async function healthy(){
    const checks=await Promise.all([readOwnerCapacity(),readStandbyCapacity()]);
    for(const s of checks)assert(s.database_bytes<350000000&&s.disk_available_bytes>900000000);
    assert(canRelieve((await one(core,'SELECT public.veo_storage_status() s')).s));
    for(const id of owners)assert((await one(core,checkIdle,[id])).ok);
}
async function proveReaders(published){
    for(const {b,rec} of samples.values()){
        const {key,line,pointer,dest,hasBody}=rec,route={...pointer,owner:dest};
        const codec=codecs[owners.indexOf(dest)];
        const sealed=await fetchSealed(route,codec.lookup(route,key),AbortSignal.timeout(12000));
        assert(codec.open(route,key,sealed)===line);
        if(hasBody){
            const [msg]=await readHistoryBatch([{...route,key,seq:'history:'+key}],AbortSignal.timeout(12000));
            assert(msg.event.p_key===key);
        }
        const actual=await one(core,'SELECT public.veo_shard_record($1,$2,$3) ptr',[b.actor,b.page_id,key]);
        assert(actual.ptr.owner===(published?dest:b.owner_id));
        assert(await readShardedEvent(access,b.actor,b.page_id,key,AbortSignal.timeout(15000))===line);
        out.readerChecks++;
    }
}
async function scan(batches,links,published){
    const records=[];
    for(const b of batches){
        const {records:items,counts}=reconcileBackup(b,readHandoffBackup(b.backup_hash),links.get(b.number));
        placements.push({number:b.number,second_count:counts[0],third_count:counts[1]});
        for(let i=0;i<2;i++)out.assigned[i]+=counts[i];
        for(const rec of items){
            const k=b.page_id+':'+rec.dest;
            if(!samples.has(k)||(!samples.get(k).rec.hasBody&&rec.hasBody))samples.set(k,{b,rec});
            records.push(rec);
        }
        links.delete(b.number);
    }
    const ids=batches.map(b=>b.batch);
    const queries=[
        `SELECT batch,bucket,encode(substring(item FOR 32),'hex') id,encode(substring(item FROM 33),'base64') sealed
         FROM veo_messages.history_blocks CROSS JOIN LATERAL unnest(items) item WHERE batch=ANY($1::uuid[])`,
        `SELECT batch,encode(lookup,'hex') id,encode(sealed,'base64') sealed
         FROM veo_messages.history WHERE batch=ANY($1::uuid[])`
    ];
    const remote=await Promise.all(stores.map((c,i)=>c.query(queries[i],[ids])));
    for(let i=0;i<2;i++){
        const {drop,keep}=proveRemote(records,owners[i],codecs[i],remote[i].rows,published);
        proofs[i].drop.push(...drop);proofs[i].keep.push(...keep);
        out.verified[i]+=drop.length+keep.length;
        out.redundant[i]+=drop.length;
    }
    out.checked+=records.length;
}
async function removeDuplicates(c,i,batches){
    const {drop,keep}=proofs[i];
    const state=await one(c,`SELECT (SELECT id FROM veo_messages.identity)=$1 ok,
        pg_database_size(current_database())::int bytes`,[owners[i]]);
    assert(state.ok&&state.bytes<340000000);
    await c.query(`CREATE TEMP TABLE verified(batch uuid,id bytea,proof bytea,retain boolean,PRIMARY KEY(batch,id)) ON COMMIT DROP`);
    for(const [retain,items] of [[false,drop],[true,keep]]){
        for(let start=0;start<items.length;start+=6000)await c.query(`INSERT INTO pg_temp.verified
          SELECT batch,decode(id,'hex'),decode(proof,'hex'),$2 FROM jsonb_to_recordset($1) x(batch uuid,id text,proof text)`,
            [JSON.stringify(items.slice(start,start+6000)),retain]);
    }
    await c.query('ANALYZE pg_temp.verified');
    // The immutable window never includes new transfers or the legacy batches.
    // Lock every affected source and surviving row on both databases.
    await c.query('SELECT 1 FROM '+table[i]+' WHERE batch=ANY($1::uuid[]) FOR UPDATE NOWAIT',[batches]);
    const snapshot=async after=>{
        const values=i===0?'veo_messages.history_all':'veo_messages.history';
        const result=await one(c,`SELECT count(*)::int n,count(v.id)::int ok FROM ${values} x
          LEFT JOIN pg_temp.verified v ON v.batch=x.batch AND v.id=x.lookup AND v.proof=sha256(x.sealed)
            AND ($2=false OR v.retain)
          WHERE x.batch=ANY($1::uuid[])`,[batches,after]);
        assert.equal(result.n,after?keep.length:keep.length+drop.length);
        assert.equal(result.ok,result.n);
    };
    await snapshot(false);
    if(drop.length&&i===0){
        // Replace only affected packed blocks. Keep the original order and
        // bucket, including when every entry in a block moves to Database 3.
        await c.query(`WITH rebuilt AS MATERIALIZED (
           SELECT b.batch,b.bucket,array_agg(item ORDER BY ord) FILTER(WHERE v.retain) items
           FROM veo_messages.history_blocks b CROSS JOIN LATERAL unnest(b.items) WITH ORDINALITY x(item,ord)
           JOIN pg_temp.verified v ON v.batch=b.batch AND v.id=substring(item FOR 32)
           WHERE b.batch=ANY($1::uuid[]) GROUP BY b.batch,b.bucket HAVING bool_or(NOT v.retain)
        ),removed AS (DELETE FROM veo_messages.history_blocks b USING rebuilt r
           WHERE b.batch=r.batch AND b.bucket=r.bucket AND r.items IS NULL)
        UPDATE veo_messages.history_blocks b SET items=r.items FROM rebuilt r
           WHERE b.batch=r.batch AND b.bucket=r.bucket AND r.items IS NOT NULL`,[batches]);
    }else if(drop.length){
        const result=await c.query(`DELETE FROM veo_messages.history m USING pg_temp.verified v
           WHERE NOT v.retain AND m.batch=v.batch AND m.lookup=v.id AND sha256(m.sealed)=v.proof`);
        assert.equal(result.rowCount,drop.length);
    }
    await snapshot(true);
}
try{
    assert(process.argv.length<=3&&['plan','publish','prune','verify'].includes(mode));
    thirdHistoryProject(env);
    assert(env.VEO_SHARD_02_READS==='true'&&env.VEO_SHARD_03_READS==='true'&&env.VEO_CONVERSATION_ROUTING==='false');
    const root=join(env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT);
    for(let i=0;i<2;i++){
        assert(existsSync(join(root,owners[i]+'.dpapi.key')));
        verifyShardKeyBackup(Buffer.from(env['VEO_SHARD_0'+(i+2)+'_DATA_KEY'],'base64url'),owners[i]);
    }
    await Promise.all(dbs.map(c=>c.connect()));
    for(const c of dbs)await c.query("SET statement_timeout='45s';SET lock_timeout='500ms';SET jit=off;SET work_mem='4MB';SET max_parallel_workers_per_gather=0");
    if(write)assert((await one(core,"SELECT pg_try_advisory_lock(hashtext('veo-recent-mirror-rebalance')) ok")).ok);
    assert(!existsSync(join(root,'online-pending.json')));
    if(write)await healthy();
    out.phase='inventory';
    const batches=(await core.query(inventory)).rows;
    assert(batches.length===126&&batches.at(-1).number===189&&batches.reduce((n,b)=>n+b.n,0)===89672);
    const ids=batches.map(b=>b.batch),published=batches.every(b=>b.published);
    assert(published||batches.every(b=>!b.published));
    assert(batches.every(b=>owners.includes(b.owner_id)));
    if(prune||mode==='verify')assert(published);
    assert(!(await one(stores[0],'SELECT EXISTS(SELECT FROM veo_messages.history WHERE batch=ANY($1::uuid[])) conflict',[ids])).conflict);
    for(let i=0;i<2;i++)assert((await one(stores[i],`SELECT (SELECT id FROM veo_messages.identity)=$1
        AND NOT EXISTS(SELECT FROM pg_index WHERE NOT indisvalid OR NOT indisready) ok`,[owners[i]])).ok);
    out.phase='directory';
    await core.query("BEGIN READ ONLY; SET LOCAL work_mem='8MB'; SET LOCAL enable_nestloop=off; SET LOCAL enable_mergejoin=off");
    const entries=(await core.query(`WITH selected AS MATERIALIZED (
        SELECT b.number,b.fb_page_id,b.tenant_id,b.page_id,b.owner_id,c.message_id,c.client_psid,c.history_digest
        FROM app_private.veo_calendar_messages_compact c
        JOIN veo_routing.calendar_batches b ON b.number=c.history_number AND b.page_id=c.page_id
        JOIN public.pages p ON p.id=b.page_id AND p.veo_tenant_id=b.tenant_id AND p.fb_page_id=b.fb_page_id AND p.veo_enabled
        WHERE c.history_number=ANY($1::int[])),
        peers AS MATERIALIZED (SELECT DISTINCT tenant_id,page_id,client_psid FROM selected),
        routed AS MATERIALIZED (SELECT page_id,client_psid,veo_routing.history_contact_owner(tenant_id,page_id,
             app_private.veo_calendar_unpack_psid(client_psid)) dest FROM peers)
        SELECT c.number,c.fb_page_id||':messaging:'||app_private.veo_calendar_unpack_mid(c.message_id) k,
        encode(c.history_digest,'hex') digest,r.dest,
        CASE WHEN h.number IS NULL THEN c.owner_id ELSE r.dest END active
        FROM selected c JOIN routed r USING(page_id,client_psid)
        LEFT JOIN veo_routing.history_placement h ON h.number=c.number`,[batches.map(b=>b.number)])).rows;
    await core.query('ROLLBACK');
    const links=new Map(batches.map(b=>[b.number,[]]));
    for(const row of entries)links.get(row.number).push(row);
    out.phase='proofs';
    let group=[],size=0;
    for(const b of batches){
        if(size&&size+b.n>6000){await scan(group,links,published);group=[];size=0;}
        group.push(b);size+=b.n;
    }
    if(group.length)await scan(group,links,published);
    assert(!links.size&&out.checked===89672);
    for(let i=0;i<2;i++){
        assert(proofs[i].keep.length===out.assigned[i]&&out.assigned[i]>0);
        assert(out.verified[i]===out.checked||(published&&out.redundant[i]===0));
    }
    out.phase='readers';
    await proveReaders(published);
    if(publish&&!published){
        out.phase='publication';
        await healthy();
        await core.query('BEGIN');
        assert((await one(core,"SELECT pg_try_advisory_xact_lock(hashtext('veo-online-history')) ok")).ok);
        await core.query('LOCK TABLE veo_routing.history_placement IN SHARE ROW EXCLUSIVE MODE NOWAIT');
        assert((await core.query(inventory)).rows.every(b=>!b.published));
        const saved=await core.query(`INSERT INTO veo_routing.history_placement(number,second_count,third_count)
           SELECT * FROM jsonb_to_recordset($1) x(number int,second_count int,third_count int)`,[JSON.stringify(placements)]);
        assert.equal(saved.rowCount,batches.length);
        await proveReaders(true);
        await core.query('COMMIT');
        assert((await core.query(inventory)).rows.every(b=>b.published));
    }
    if(prune){
        out.phase='pruning';
        // Proof collection can run while the previous readers drain.
        const delay=await one(core,`SELECT greatest(0,extract(epoch FROM max(published_at)+
            interval '5 minutes'-clock_timestamp()))::float8 seconds FROM veo_routing.history_placement
            WHERE number=ANY($1::int[])`,[batches.map(b=>b.number)]);
        assert(delay.seconds<=300);
        if(delay.seconds>0)await new Promise(resolve=>setTimeout(resolve,delay.seconds*1000+1000));
        await healthy();
        assert((await core.query(inventory)).rows.every(b=>b.published&&b.settled));
        await Promise.all(stores.map(c=>c.query('BEGIN')));
        await Promise.all(stores.map((c,i)=>removeDuplicates(c,i,ids)));
        assert((await core.query(inventory)).rows.every(b=>b.published&&b.settled));
        await stores[0].query('COMMIT');
        await stores[1].query('COMMIT');
        out.phase='postcheck';
        await proveReaders(true);
    }
    if(mode==='verify')assert(out.redundant.every(n=>n===0));
    out.phase=publish?'published':prune?'pruned':mode==='verify'?'verified':'planned';
}catch(e){
    process.exitCode=1;
    out.error=e.code||e.name;out.position=e.position;
    out.line=e.stack?.match(/(rebalance-[a-z]+.mjs:\d+)/)?.[1];
}finally{
    await Promise.allSettled(dbs.map(c=>c.end()));
    console.log(JSON.stringify(out));
}
