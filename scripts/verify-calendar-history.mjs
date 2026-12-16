// Read-only after migration. Compare each directory proof, independent
// encrypted local copy and owner ciphertext without logging customer data.
import assert from 'node:assert/strict';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {ownerHistoryLayout,secondaryClient} from './lib/veo-second-database.mjs';
import {readHandoffBackup} from './lib/veo-handoff-backup.mjs';
import {historyCodec,SHARD_OWNER,readShardedEvent,readHistoryBatch} from '../src/lib/veo-shard-history.mjs';

const db=maintenanceClient(),owner=secondaryClient(),codec=historyCodec();
const out={phase:'connect',verified:0,empty:0,messages:0,apiReads:0};
const one=async(c,q,p)=>(await c.query(q,p)).rows[0];
const access={async rpc(name,args){
    assert.equal(name,'veo_shard_record');
    return {data:(await one(db,'SELECT public.veo_shard_record($1,$2,$3) ptr',
        [args.p_actor,args.p_page,args.p_key])).ptr};
}};
try{
    await Promise.all([db.connect(),owner.connect()]);
    for(const c of [db,owner])await c.query(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
        SET LOCAL statement_timeout='25s';SET LOCAL lock_timeout='500ms';SET LOCAL work_mem='2MB';
        SET LOCAL jit=off;SET LOCAL max_parallel_workers_per_gather=0`);
    const layout=await ownerHistoryLayout(owner);
    out.phase='directory';
    assert((await one(owner,'SELECT id FROM veo_messages.identity')).id===SHARD_OWNER);
    const batches=(await db.query(`SELECT b.*,v.owner_id actor FROM veo_routing.calendar_batches b
        JOIN public.pages p ON p.id=b.page_id AND p.fb_page_id=b.fb_page_id AND p.veo_tenant_id=b.tenant_id AND p.veo_enabled
        JOIN public.veo_tenants v ON v.id=b.tenant_id ORDER BY number`)).rows;
    const total=batches.reduce((n,b)=>n+b.rows_verified,0);
    assert.equal((await one(db,`SELECT count(*)::int n FROM app_private.veo_calendar_messages_compact
       WHERE history_number IS NOT NULL`)).n,total);
    const expected=await one(db,'SELECT coalesce(sum(rows_verified),0)::int n FROM veo_routing.history');
    assert.equal((await one(owner,`SELECT count(*)::int n FROM ${layout.records}`)).n,total+expected.n);
    const checks=new Set();
    for(const b of batches){
        assert.equal(b.owner_id,SHARD_OWNER);
        out.number=b.number;
        out.phase='recovery';
        const saved=readHandoffBackup(b.backup_hash);
        assert.equal(saved.length,b.rows_verified);
        const byId=new Map();
        for(const r of saved){
            const obj=JSON.parse(r.line),p=r.pointer;
            assert(p.page===b.page_id && p.tenant===b.tenant_id && p.owner===b.owner_id && p.batch===b.batch);
            assert(obj.status==='done' && obj.page_id===p.page && obj.event_key.startsWith(b.fb_page_id+':messaging:'));
            const empty=Object.keys(obj.payload).length===0;
            const m=obj.payload?.entry?.[0]?.messaging?.[0];
            if(!empty)assert(m?.message?.mid && obj.event_key===b.fb_page_id+':messaging:'+m.message.mid);
            const id=codec.lookup(p,obj.event_key);
            byId.set(id,{...r,key:obj.event_key,empty,m});
        }
        assert.equal(byId.size,b.rows_verified);
        out.phase='proof';
        const records=(await db.query(`SELECT $2::text||':messaging:'||app_private.veo_calendar_unpack_mid(c.message_id) event_key,
          encode(c.history_digest,'hex') digest,c.history_evidence evidence,c.outbound,
          app_private.veo_calendar_unpack_psid(c.client_psid) psid,c.occurred_at,c.history_received
          FROM app_private.veo_calendar_messages_compact c
          WHERE c.history_number=$1 AND c.page_id=$3 AND NOT EXISTS(SELECT FROM public.veo_event_inbox i
            WHERE i.event_key=$2::text||':messaging:'||app_private.veo_calendar_unpack_mid(c.message_id))`,[b.number,b.fb_page_id,b.page_id])).rows;
        assert.equal(records.length,b.rows_verified);
        const ptr={owner:b.owner_id,tenant:b.tenant_id,page:b.page_id,batch:b.batch};
        for(const row of records){
            const r=byId.get(codec.lookup(ptr,row.event_key));
            assert(r && !r.checked && row.digest===r.pointer.digest);
            const original=JSON.parse(r.line);
            assert(row.occurred_at.getTime()===Date.parse(original.occurred_at) &&
                row.history_received.getTime()===Date.parse(original.received_at));
            r.checked=true;
            if(r.empty){
                assert.equal(row.evidence,null);
                out.empty++;
            }else{
                assert(r.m.sender.id===(row.outbound?b.fb_page_id:row.psid));
                assert(r.m.recipient.id===(row.outbound?row.psid:b.fb_page_id));
                assert(row.evidence===(!row.outbound && !!r.m.message.text));
                out.messages++;
            }
        }
        out.phase='readback';
        const data=await owner.query({text:`SELECT encode(lookup,'hex') id,encode(sealed,'base64') body FROM ${layout.records} WHERE batch=$1`,values:[b.batch],query_timeout:120000});
        assert.equal(data.rowCount,b.rows_verified);
        const samples=[];
        for(const {id,body} of data.rows){
            const r=byId.get(id);
            assert(r?.checked && codec.open(r.pointer,r.key,Buffer.from(body,'base64').toString('hex'))===r.line);
            if(!checks.has(b.page_id+String(r.empty))){
                samples.push(r);
                checks.add(b.page_id+String(r.empty));
            }
            byId.delete(id);
            out.verified++;
        }
        assert.equal(byId.size,0);
        out.phase='readers';
        for(const r of samples){
            const line=await readShardedEvent(access,b.actor,b.page_id,r.key,AbortSignal.timeout(15000));
            assert(line===r.line);
            if(!r.empty){
                const [result]=await readHistoryBatch([{...r.pointer,key:r.key,seq:'history:'+r.key}],AbortSignal.timeout(15000));
                assert(result.event.p_key===r.key);
            }
            out.apiReads++;
        }
        if(process.argv.includes('--progress'))console.log(JSON.stringify({number:b.number,verified:out.verified}));
    }
    assert.equal(total,out.verified);
    out.batches=batches.length;
    out.phase='verified';
}catch(e){
    out.error=e.code||e.name;out.line=e.stack?.match(/verify-calendar-history\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
}finally{
    await Promise.allSettled([db.end(),owner.end()]);
    console.log(JSON.stringify(out));
}
