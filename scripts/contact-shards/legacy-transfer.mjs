// Operator-only migration of the original December 15 calendar directory.
// No contact masters, ledger rows, pending events or pinned receipts are edited.
import assert from 'node:assert/strict';
import pg from 'pg';
import {setTimeout as wait} from 'node:timers/promises';
import {existsSync,readFileSync,writeFileSync,mkdirSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {maintenanceClient} from '../lib/veo-paused-maintenance.mjs';
import {secondaryClient} from '../lib/veo-second-database.mjs';
import {candidateOptions} from '../lib/veo-third-database.mjs';
import {historyDirectory} from '../lib/veo-history-directory.mjs';
import {recovery} from '../lib/packed-owner.mjs';
import {verifyShardKeyBackup} from '../lib/veo-local-recovery.mjs';
import {fitsOwner} from '../lib/veo-history-capacity.mjs';
import {readOwnerCapacity,readStandbyCapacity} from '../../src/lib/veo-owner-capacity.mjs';
import {canRelieve,checkIdle,singleOwnerEnabled} from '../lib/veo-live-offload.mjs';
import {historyCodec,fetchSealed,readHistoryBatch,SHARD_OWNER as two,THIRD_HISTORY_OWNER as three} from '../../src/lib/veo-shard-history.mjs';
import {placement,splitBackup,proof,stored} from './legacy-layout.mjs';
import {RESTORED_PROJECT} from '../lib/veo-restored-baseline.mjs';

const [mode='plan']=process.argv.slice(2);
const core=maintenanceClient(),second=secondaryClient(),third=new pg.Client({...candidateOptions(process.env),query_timeout:60000});
const clients=[core,second,third],src=historyCodec(process.env,two),dst=historyCodec(process.env,three);
const folder=join(process.env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT,'repartition-v1');
const one=async(c,sql,p)=>(await c.query(sql,p)).rows[0];
const state={mode,phase:'config',batches:0,second:0,third:0,staged:0,removed:0};
const query=async(c,sql)=>c.query(sql);
const healthy=async()=>{
    const [a,b]=await Promise.all([readOwnerCapacity(),readStandbyCapacity()]);
    for(const h of [a,b])assert(h.disk_available_bytes>900000000&&h.database_bytes<350000000);
    for(let attempt=0;;attempt++){
        const s=(await one(core,'SELECT public.veo_storage_status() s')).s;
        if(canRelieve(s))break;
        if(attempt===20)throw Error('Resource pause');
        if(attempt%4===0)console.log(JSON.stringify({phase:'resource pause',attempt}));
        await wait(15000);
    }
    for(const id of [two,three])assert((await one(core,checkIdle,[id])).ok);
};
async function lock(c,id){
    const s=await one(c,`SELECT (SELECT id FROM veo_messages.identity)=$1 AND
       pg_try_advisory_xact_lock(hashtextextended('veo-owner-optional-storage',0)) ok,
       pg_database_size(current_database())::int bytes`,[id]);
    assert(s.ok);
    return s.bytes;
}
async function sample(...args){
    for(let attempt=0;;attempt++){
        try{return await readSample(...args);}
        catch(error){
            if(attempt===3||!['TimeoutError','AbortError','TypeError'].includes(error.name))throw error;
            await wait(1500*(attempt+1));
        }
    }
}
async function readSample(c,r,b,owner,checkRoute){
    if(!r)return;
    const ptr={...r.pointer,owner},codec=owner===two?src:dst;
    const hex=await fetchSealed(ptr,codec.lookup(ptr,r.key),AbortSignal.timeout(10000));
    assert(codec.open(ptr,r.key,hex)===r.line);
    if(checkRoute){
        const {p}=await one(c,'SELECT public.veo_shard_record($1,$2,$3) p',[b.actor,b.page_id,r.key]);
        for(const k of ['page','batch','tenant','owner','digest'])assert.equal(p[k],ptr[k]);
        if(JSON.parse(r.line).payload?.entry?.[0]?.id){
            const [event]=await readHistoryBatch([p],AbortSignal.timeout(10000));
            assert.equal(event.event.p_key,r.key);
        }
    }
}
// An interrupted transfer reuses only fully authenticated ciphertext. No
// plaintext is written to disk. These files are disposable migration staging.
function seal(b,rows){
    const path=join(folder,b.batch+'.sealed');
    const prior=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):null;
    if(prior)assert.equal(prior.length,rows.length);
    const encoded=rows.map(({pointer,line,key},i)=>{
        const p={...pointer,owner:three},id=dst.lookup(p,key);
        const body=prior?Buffer.from(prior[i],'base64'):Buffer.from(dst.seal(id,line),'hex');
        assert(dst.open(p,key,body.toString('hex'))===line);
        return {id,body};
    });
    if(!prior&&mode==='transfer'){
        mkdirSync(folder,{recursive:true});
        writeFileSync(path+'.tmp',JSON.stringify(encoded.map(r=>r.body.toString('base64'))),{flush:true});
        renameSync(path+'.tmp',path);
    }
    return encoded;
}
async function send(b,items){
    const wanted={n:items.length,proof:items.length?proof(items):null};
    const existing=await stored(third,b.batch,false);
    if(!existing.n&&wanted.n&&mode==='transfer'&&!b.split){
        await third.query('BEGIN');
        const bytes=await lock(third,three);
        assert(fitsOwner(bytes,items.reduce((n,i)=>n+i.body.length,0),items.length));
        for(let i=0;i<items.length;i+=1000){
            const part=items.slice(i,i+1000);
            const tuples=part.map((_,k)=>'($'+(k*2+2)+',$1,$'+(k*2+3)+')');
            await third.query('INSERT INTO veo_messages.history(lookup,batch,sealed) VALUES '+tuples.join(','),
                [b.batch,...part.flatMap(r=>[Buffer.from(r.id,'hex'),r.body])]);
        }
        assert.deepEqual(await stored(third,b.batch,false),wanted);
        await third.query('COMMIT');
        state.staged+=items.length;
    }else assert.deepEqual(existing,wanted);
    return wanted;
}
async function prune(b,full,wanted,remote,outgoing){
    // In-flight readers may retain the old pointer for up to one request.
    const {ok}=await one(core,`SELECT EXISTS(SELECT FROM veo_routing.history_placement
        WHERE number=$1 AND second_count=$2 AND third_count=$3
          AND published_at<clock_timestamp()-interval '5 minutes') ok`,[b.number,wanted.n,remote.n]);
    assert(ok&&remote.n===outgoing.length&&remote.n+wanted.n===full.n);
    await Promise.all([second.query('BEGIN'),third.query('BEGIN')]);
    // Only this batch needs to be protected on the surviving owner. A
    // different batch can still be copied while these rows are locked.
    const {n}=await one(third,`SELECT count(*)::int n FROM (
        SELECT lookup FROM veo_messages.history WHERE batch=$1 FOR SHARE NOWAIT
    ) locked`,[b.batch]);
    assert.equal(n,remote.n);
    const size=await lock(second,two);
    assert(size<340000000);
    await second.query('LOCK TABLE veo_messages.history_blocks,veo_messages.history IN SHARE ROW EXCLUSIVE MODE NOWAIT');
    assert.deepEqual(await stored(third,b.batch,false),remote);
    assert.deepEqual(await stored(second,b.batch,true),full);
    const result=await second.query(`WITH obsolete AS MATERIALIZED (
        SELECT decode(s,'hex') lookup FROM unnest($2::text[]) s
    ), blocks AS MATERIALIZED (
        SELECT b.bucket,array_agg(item ORDER BY pos) FILTER(WHERE x.lookup IS NULL) items,
            count(x.lookup)::int n
        FROM veo_messages.history_blocks b CROSS JOIN LATERAL unnest(b.items) WITH ORDINALITY r(item,pos)
        LEFT JOIN obsolete x ON x.lookup=substring(item FOR 32)
        WHERE b.batch=$1 GROUP BY b.bucket
    ), gone AS (
        DELETE FROM veo_messages.history_blocks b USING blocks k WHERE b.batch=$1 AND b.bucket=k.bucket
           AND k.items IS NULL RETURNING k.n
    ), changed AS (
        UPDATE veo_messages.history_blocks b SET items=k.items FROM blocks k
        WHERE b.batch=$1 AND b.bucket=k.bucket AND k.items IS NOT NULL AND k.n>0 RETURNING k.n
    ) SELECT sum(n)::int removed FROM (SELECT n FROM gone UNION ALL SELECT n FROM changed) x`,
        [b.batch,outgoing.map(r=>r.id)]);
    assert.equal(result.rows[0].removed,outgoing.length);
    assert.deepEqual(await stored(second,b.batch,true),wanted);
    await second.query('COMMIT');
    await third.query('ROLLBACK');
    state.removed+=outgoing.length;
    if(state.batches%3===2||state.batches===47){
        await second.query('VACUUM (TRUNCATE OFF,PARALLEL 0,INDEX_CLEANUP ON) veo_messages.history_blocks');
    }
}
async function awaitGrace(b){
    const deadline=Date.now()+12*60*1000;
    while(Date.now()<deadline){
        const row=await one(core,`SELECT second_count,third_count,extract(epoch FROM published_at
            + interval '5 minutes'-clock_timestamp())::float8 remaining
            FROM veo_routing.history_placement WHERE number=$1`,[b.number]);
        if(row&&row.remaining<0){
            Object.assign(b,{split:true,second_count:row.second_count,third_count:row.third_count});
            return;
        }
        await wait(Math.min(30000,Math.max(2000,(row?.remaining??12)*1000+1000)));
    }
    throw Error('Pending publication or grace period');
}
async function run(){
    assert(['plan','transfer','prune','verify'].includes(mode)&&process.argv.length<=3);
    assert(singleOwnerEnabled(process.env));
    verifyShardKeyBackup(Buffer.from(process.env.VEO_SHARD_03_DATA_KEY,'base64url'),three);
    const {manifest,batch}=recovery();
    await Promise.all(clients.map(async c=>{
        await c.connect();await query(c,"SET statement_timeout='28s';SET lock_timeout='600ms';SET jit=off;SET work_mem='3MB';SET max_parallel_workers_per_gather=0");
    }));
    for(const [db,id] of [[second,two],[third,three]])assert((await one(db,`SELECT (SELECT id FROM veo_messages.identity)=$1
        AND NOT EXISTS(SELECT FROM pg_index WHERE NOT indisvalid OR NOT indisready) ok`,[id])).ok);
    assert((await one(core,"SELECT pg_try_advisory_lock(hashtext($1)) ok",['veo-legacy-calendar-'+(mode==='prune'?'prune':'transfer')])).ok);
    await healthy();
    state.phase='directory';
    const jobs=(await historyDirectory(core)).filter(b=>!b.recent);
    assert(jobs.length===48&&jobs.every(b=>b.number<=55&&b.owner_id===two)&&jobs.reduce((s,b)=>s+b.n,0)===388968);
    if(mode==='verify')assert(jobs.every(b=>b.split));
    const layout=await placement(core);
    let checked=Date.now();
    if(mode==='prune')await second.query('VACUUM (TRUNCATE OFF,PARALLEL 0,INDEX_CLEANUP ON) veo_messages.history_blocks');
    for(const b of jobs){
        if(mode==='transfer'&&b.split){state.batches++;state.second+=b.second_count;state.third+=b.third_count;continue;}
        if(mode==='prune')await awaitGrace(b);
        if(Date.now()-checked>75000){await healthy();checked=Date.now();}
        state.phase='backup';state.number=b.number;
        const [keep,move]=splitBackup(b,layout);
        const group=manifest.find(g=>g.batch===b.batch);
        assert(group.n===b.n);
        const encrypted=batch(group),items=new Map(encrypted.map(r=>[r.id,Buffer.from(r.body,'base64')]));
        assert.equal(items.size,b.n);
        const source=rows=>rows.map(({key,pointer,line})=>{
            const id=src.lookup(pointer,key),body=items.get(id);
            assert(body&&items.delete(id));
            assert(src.open(pointer,key,body.toString('hex'))===line);
            return {id,body};
        });
        const remaining=source(keep),outgoing=source(move);
        assert(!items.size);
        const full={n:b.n,proof:group.digest},wanted={n:keep.length,proof:keep.length?proof(remaining):null};
        const current=await stored(second,b.batch,true);
        if(b.split){
            assert(b.second_count===keep.length&&b.third_count===move.length);
            assert.deepEqual(current,current.n===b.n?full:wanted);
        }else assert.deepEqual(current,full);
        if(mode!=='plan'){
            state.phase='destination';
            const remote=await send(b,seal(b,move));
            if(mode==='transfer'&&!b.split){
                await sample(core,move[0],b,three,false);
                await core.query("BEGIN; SET LOCAL lock_timeout='15s'");
                await core.query("SELECT pg_advisory_xact_lock(hashtext('veo-online-history'))");
                assert.deepEqual(await stored(third,b.batch,false),remote);
                await core.query('INSERT INTO veo_routing.history_placement(number,second_count,third_count) VALUES($1,$2,$3)',[b.number,keep.length,move.length]);
                const check=async(r,id)=>{
                    if(!r)return;
                    const {p}=await one(core,'SELECT public.veo_shard_record($1,$2,$3) p',[b.actor,b.page_id,r.key]);
                    assert(p.owner===id&&p.batch===b.batch&&p.digest===r.pointer.digest);
                };
                await check(keep[0],two);await check(move[0],three);
                await core.query('COMMIT');
            }
            state.phase='readers';
            if(mode!=='prune'||current.n!==wanted.n)
                await Promise.all([sample(core,keep[0],b,two,true),sample(core,move[0],b,three,true)]);
            if(mode==='prune'&&current.n!==wanted.n)await prune(b,full,wanted,remote,outgoing);
            if(mode==='verify')assert.deepEqual(current,wanted);
        }
        state.second+=keep.length;state.third+=move.length;state.batches++;
        if(state.batches%4===0)console.log(JSON.stringify(state));
    }
    state.phase='complete';
}
try{await run()}catch(e){
    state.error=e.code||e.name;state.position=e.position;state.line=e.stack?.match(/legacy-\w+.mjs:\d+/)?.[0];
    process.exitCode=1;
}finally{await Promise.allSettled(clients.map(c=>c.end()));console.log(JSON.stringify(state))}
