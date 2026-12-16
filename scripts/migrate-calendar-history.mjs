// Supervised only. Default rehearsal exercises the SQL and rolls both databases back.
// A release is bound to the reviewed code and a maximum number of batches.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {requireOriginalHistory,secondaryClient} from './lib/veo-second-database.mjs';
import {backupHistory} from './lib/veo-handoff-backup.mjs';
import {digest} from './lib/database-migration-safety.mjs';
import {checkHost,historyHost,fitsOwner,placementTarget} from './lib/veo-history-capacity.mjs';
import {controls,idle,pick,groupHistory,link,fence,remove,parity} from './lib/veo-calendar-handoff.mjs';
import {historyCodec,fetchSealed,SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';

const core=maintenanceClient(),owner=secondaryClient(),codec=historyCodec();
core.on('error',()=>{out.connection='core';});
owner.on('error',()=>{out.connection='owner';});
const one=async(db,q,p)=>(await db.query(q,p)).rows[0];
const count=async(db)=>Number((await one(db,'SELECT pg_database_size(current_database()) bytes')).bytes);
const size=Number(process.argv[2]||50),limit=Number(process.argv[3]||1);
const version=digest([import.meta.url,'./lib/veo-calendar-handoff.mjs','./lib/veo-history-capacity.mjs',
    './lib/veo-paused-maintenance.mjs','./verify-veo-vercel.mjs','./lib/veo-handoff-backup.mjs',
    '../supabase/migrations/202612150027_veo_calendar_history.sql'].map(p=>digest(readFileSync(new URL(p,import.meta.url)))).join('/'));
const commit=process.argv[4]==='--commit='+version;
const out={phase:'connect',version};
let baseline;
const settings="SET LOCAL timezone='UTC'; SET LOCAL datestyle='ISO, MDY'; SET LOCAL statement_timeout='45s'; SET LOCAL idle_in_transaction_session_timeout='180s'; SET LOCAL lock_timeout='500ms'; SET LOCAL work_mem='2MB'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0";
async function capacity(){
    out.phase='host';
    for(let i=0;i<16;i++){
        const hosts=await Promise.all([historyHost(false),historyHost(true)]);
        if(hosts.every(checkHost))return;
        console.log(JSON.stringify({phase:'waiting',hosts}));
        if(i<15)await sleep(25000);
    }
    throw Error('Host capacity');
}
async function recover(groups){
    const proofs=[];
    for(const group of groups){
        const {hash,restored}=backupHistory(group.map(r=>({pointer:r.pointer,line:r.line})));
        group.backup=hash;
        assert.equal(group.length,restored.length);
        for(const [i,r] of restored.entries()){
            assert(group[i].line===r.line);
            assert.deepEqual(group[i].pointer,r.pointer);
        }
        for(const r of restored)proofs.push(digest(r.line));
    }
    // Each reopened line is already present byte-for-byte in pg_temp.picked.
    // Bind the SQL reconstruction to its SHA-256 instead of retransmitting personal data.
    assert(new Set(proofs).size===proofs.length);
    // The new batch number has no statistics until after commit. Avoid a
    // full re-scan for each calendar row when PostgreSQL predicts one match.
    await core.query(`ALTER TABLE pg_temp.picked ADD PRIMARY KEY(event_key);
        CREATE UNIQUE INDEX ON pg_temp.picked(page_id,message_id); ANALYZE pg_temp.picked`);
    const matched=await one(core,`SELECT count(*)::int n FROM pg_temp.picked s
        JOIN unnest($1::text[]) proof ON encode(sha256(convert_to(s.line,'UTF8')),'hex')=proof
        CROSS JOIN LATERAL json_populate_record(NULL::public.veo_event_inbox,s.line::json) r
        WHERE row_to_json(r)::text=s.line`,[proofs]);
    assert.equal(matched.n,groups.reduce((n,g)=>n+g.length,0));
}
async function saveOwner(rows){
    await owner.query("BEGIN; SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='20s'; SET LOCAL idle_in_transaction_session_timeout='180s'");
    assert((await one(owner,`SELECT EXISTS(SELECT FROM veo_messages.identity WHERE id=$1)
        AND NOT EXISTS(SELECT FROM veo_messages.inbox) ok`,[SHARD_OWNER])).ok);
    const sealed=rows.map(r=>Buffer.from(codec.seal(r.id,r.line),'hex'));
    const bytes=sealed.reduce((n,s)=>n+s.length,0);
    assert(fitsOwner(await count(owner),bytes,rows.length));
    out.phase='copy';
    await owner.query("SET LOCAL statement_timeout='55s'");
    for(let i=0;i<rows.length;i+=1000){
        const part=rows.slice(i,i+1000);
        await owner.query({text:`INSERT INTO veo_messages.history(lookup,batch,sealed)
          SELECT decode(id,'hex'),batch,decode(body,'base64') FROM unnest($1::text[],$2::uuid[],$3::text[]) v(id,batch,body)
          ON CONFLICT(lookup) DO NOTHING`,values:[part.map(r=>r.id),part.map(r=>r.pointer.batch),sealed.slice(i,i+1000).map(s=>s.toString('base64'))],query_timeout:65000});
        if(i%4000===0)await core.query('SELECT 1');
    }
    if(commit){
        await owner.query('COMMIT');
        await owner.query("BEGIN; SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='20s'; SET LOCAL idle_in_transaction_session_timeout='180s'");
    }
    out.phase='readback';
    await owner.query('LOCK TABLE veo_messages.history IN SHARE MODE');
    assert(await count(owner)<placementTarget);
    const batches=[...new Set(rows.map(r=>r.pointer.batch))];
    const saved=await owner.query("SELECT encode(lookup,'hex') id,batch,encode(sha256(sealed),'hex') proof FROM veo_messages.history WHERE batch=ANY($1::uuid[])",[batches]);
    assert.equal(saved.rowCount,rows.length);
    const expected=new Map(rows.map((r,i)=>[r.id,i]));
    const different=saved.rows.filter(({id,proof})=>expected.has(id)&&digest(sealed[expected.get(id)])!==proof);
    for(let i=0;i<different.length;i+=1000){
        const ids=different.slice(i,i+1000).map(r=>r.id);
        const previous=await owner.query(`SELECT encode(lookup,'hex') id,sealed FROM veo_messages.history
            WHERE lookup IN (SELECT decode(id,'hex') FROM unnest($1::text[]) id)`,[ids]);
        assert.equal(previous.rowCount,ids.length);
        for(const r of previous.rows)sealed[expected.get(r.id)]=r.sealed;
    }
    for(const {id,batch,proof} of saved.rows){
        const i=expected.get(id),r=rows[i];
        assert(r && r.pointer.batch===batch);
        // A retry may have found a committed ciphertext with a different IV.
        // Read it in full whenever its stored digest differs from our exact bytes.
        assert(digest(sealed[i])===proof && codec.open(r.pointer,r.event_key,sealed[i].toString('hex'))===r.line);
        expected.delete(id);
    }
    assert.equal(expected.size,0);
    out.phase='api';
    if(commit)for(const batch of batches){
        const r=rows.find(r=>r.pointer.batch===batch);
        const body=await fetchSealed(r.pointer,r.id,AbortSignal.timeout(12000));
        assert(codec.open(r.pointer,r.event_key,body)===r.line);
    }
    return bytes;
}
async function publish(groups,rows){
    out.phase='lock';
    await core.query(fence);
    assert((await one(core,idle,[SHARD_OWNER])).ok);
    const numbers=[],batches=[];
    for(const group of groups){
        const {pointer:p,fb}=group[0];
        const {number}=await one(core,`INSERT INTO veo_routing.calendar_batches(batch,owner_id,page_id,tenant_id,
          fb_page_id,backup_hash,rows_verified) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING number`,
        [p.batch,p.owner,p.page,p.tenant,fb,group.backup,group.length]);
        numbers.push(number);
        batches.push(p.batch);
    }
    out.phase='link';
    assert.equal((await core.query(link,[batches])).rowCount,rows.length);
    out.phase='handoff';
    assert.equal((await core.query(remove,[numbers])).rowCount,rows.length);
    out.phase='parity';
    assert.equal((await one(core,parity,[numbers])).n,rows.length);
    for(const group of groups){
        const r=group.find(x=>!x.cleared)||group[0],p=r.pointer;
        const check=await one(core,`SELECT veo_routing.calendar_replay($1) ok,
          public.veo_shard_record(owner_id,$2,$1) ptr FROM public.veo_tenants WHERE id=$3`,[r.event_key,p.page,p.tenant]);
        assert(check.ok && Object.keys(p).every(k=>check.ptr[k]===p[k]));
        if(!r.cleared){
            const {payload,occurred_at}=JSON.parse(r.line);
            const event={p_key:r.event_key,p_at:occurred_at,p_payload:payload,p_fb_page:r.fb};
            assert.deepEqual((await one(core,"SELECT public.veo_conversation_queue('reserve',$1) v",[JSON.stringify([event])])).v,[]);
            assert((await one(core,'SELECT public.veo_ingest_event($1,$2,$3,$4) ok',[r.fb,r.event_key,occurred_at,payload])).ok);
            assert(!(await one(core,'SELECT EXISTS(SELECT FROM public.veo_event_inbox WHERE event_key=$1) dup',[r.event_key])).dup);
        }
    }
    assert.deepEqual(await one(core,controls),baseline);
    assert((await one(owner,'SELECT true ok')).ok);
    out.phase='commit';
    await core.query(commit?'COMMIT':'ROLLBACK');
    await owner.query('ROLLBACK');
    const confirmed=await one(core,'SELECT coalesce(sum(rows_verified),0)::int n FROM veo_routing.calendar_batches WHERE batch=ANY($1::uuid[])',[batches]);
    assert.equal(confirmed.n,commit?rows.length:0);
}
try{
    assert(Number.isInteger(size)&&size>=1&&size<=10000 && Number.isInteger(limit)&&limit>=1&&limit<=42);
    assert(process.argv.length<=4||(process.argv.length===5&&commit));
    await Promise.all([core.connect(),owner.connect()]);
    await requireOriginalHistory(owner);
    for(let batch=1;batch<=(commit?limit:1);batch++){
        out.batch=batch;
        await capacity();
        out.phase='preflight';
        const start=Date.now();
        await beginMaintenance(core,[],out,{calendarTransfer:true});
        await core.query(settings);
        assert((await one(core,idle,[SHARD_OWNER])).ok);
        if(!baseline)baseline=await one(core,controls);
        const coreBytes=await count(core);
        assert(coreBytes>0 && out.availableDisk>750*1048576);
        out.phase='select';
        let cursor='';
        for(;;){
            const selected=await core.query(pick,[size,cursor]);
            if(selected.rowCount>0)break;
            const next=await one(core,`SELECT event_key FROM public.veo_event_inbox
               WHERE event_key>$1 AND status='done' AND last_error IS NULL AND lease_until IS NULL
               AND received_at<now()-interval '7 days' AND occurred_at<now()-interval '7 days'
               ORDER BY event_key OFFSET 11999 LIMIT 1`,[cursor]);
            if(!next)break;
            cursor=next.event_key;
            await core.query('DROP TABLE pg_temp.picked');
        }
        const rows=(await core.query('SELECT event_key,page_id,tenant,fb,cleared,line FROM pg_temp.picked ORDER BY event_key COLLATE "C"')).rows;
        if(!rows.length){await core.query('ROLLBACK');out.phase='exhausted';break;}
        assert(rows.length<=size);
        out.selectMs=Date.now()-start;
        const groups=groupHistory(rows,codec);
        out.events=rows.length;
        out.cleared=rows.filter(r=>r.cleared).length;
        out.phase='restore';
        await recover(groups);
        out.restoreMs=Date.now()-start-out.selectMs;
        out.encrypted=await saveOwner(rows);
        out.ownerMs=Date.now()-start-out.selectMs-out.restoreMs;
        await publish(groups,rows);
        out.totalMs=Date.now()-start;
        out.phase=commit?'committed':'rehearsed';
        Object.assign(out,{coreBytes:await count(core),ownerBytes:await count(owner),pending:baseline.pending,errors:baseline.errors});
        console.log(JSON.stringify(out));
    }
    if(out.phase==='exhausted')console.log(JSON.stringify(out));
}catch(e){
    out.error=e.code||e.name;out.routine=e.routine;out.position=e.position||e.internalPosition;
    out.line=e.stack?.match(/migrate-calendar-history\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
    console.log(JSON.stringify(out));
}finally{await Promise.allSettled([core.end(),owner.end()]);}
