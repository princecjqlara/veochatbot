// Run against the pinned paused pair. Default is a dry run. Raw customer
// records exist only in memory, and only authenticated ciphertext leaves this host.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {maintenanceClient,beginMaintenance} from './lib/veo-paused-maintenance.mjs';
import {verifyShardKeyBackup} from './lib/veo-local-recovery.mjs';
import {requireOriginalHistory,secondaryClient} from './lib/veo-second-database.mjs';
import {historyCodec,SHARD_OWNER,readShardedEvent} from '../src/lib/veo-shard-history.mjs';

const c=maintenanceClient(),s=secondaryClient(),codec=historyCodec();
const sha=x=>createHash('sha256').update(x).digest('hex');
const rows=async(db,q,p)=>(await db.query(q,p)).rows;
const one=async(db,q,p)=>(await rows(db,q,p))[0];
const report={phase:'connect'};
const expanded=process.argv[2]==='--expand';
const args=process.argv.slice(expanded?3:2);
const max=Number(args[0]||100), expected=args[1];
assert(args.length<=2);
const selection=`
WITH sizes AS MATERIALIZED (
 SELECT i.page_id,count(*) n FROM public.veo_event_inbox i JOIN public.pages p ON p.id=i.page_id
 WHERE p.veo_enabled AND i.status='done' AND i.payload<>'{}'
   AND i.received_at<now()-interval '7 days' AND i.last_error IS NULL AND i.lease_until IS NULL
 GROUP BY 1
), chosen AS MATERIALIZED (
 -- Bound work by selecting a single larger Page per expansion.
 SELECT page_id FROM sizes WHERE CASE WHEN $2 THEN n BETWEEN 10001 AND 60000 ELSE n BETWEEN 1 AND 10000 END
 ORDER BY n,page_id LIMIT CASE WHEN $2 THEN 1 END
), candidates AS MATERIALIZED (
 SELECT i.event_key,i.page_id,p.veo_tenant_id tenant,veo_routing.history_peer(i.payload) peer,
     i.received_at,i.status='done' AND i.lease_until IS NULL AND i.last_error IS NULL
       AND i.received_at<now()-interval '7 days' AND i.occurred_at<now()-interval '7 days'
       AND i.payload#>>'{entry,0,id}'=p.fb_page_id AND pg_column_size(i.payload)<120000
       AND (NOT $2 OR (i.payload->>'object'='page' AND
            (i.payload#>'{entry,0,messaging,0,message}' IS NOT NULL OR i.payload#>'{entry,0,standby,0,message}' IS NOT NULL)
            AND i.event_key=p.fb_page_id||CASE WHEN i.payload#>'{entry,0,messaging}' IS NULL THEN ':standby:' ELSE ':messaging:' END
                 ||coalesce(i.payload#>>'{entry,0,messaging,0,message,mid}',i.payload#>>'{entry,0,standby,0,message,mid}')) ) ok
 FROM chosen x JOIN public.veo_event_inbox i USING(page_id) JOIN public.pages p ON p.id=i.page_id
 WHERE i.payload<>'{}'
), eligible AS MATERIALIZED (
 SELECT m.page_id,m.peer,count(*) n
 FROM candidates m JOIN public.contacts ct ON ct.page_id=m.page_id AND ct.psid=m.peer
 WHERE m.peer IS NOT NULL AND m.tenant IS NOT NULL
   AND EXISTS(SELECT FROM veo_routing.buckets b WHERE b.slot=veo_routing.slot(m.tenant,m.page_id,m.peer) AND b.owner_id=$3)
   AND coalesce(ct.last_interaction_at,'-infinity')<now()-interval '7 days'
   AND coalesce(ct.last_inbound_at,'-infinity')<now()-interval '7 days'
   AND NOT EXISTS(SELECT FROM veo_routing.lanes l WHERE l.page_id=m.page_id AND l.psid=m.peer)
   AND NOT EXISTS(SELECT FROM public.veo_event_inbox q WHERE q.status<>'done'
      AND q.conversation_key=m.page_id::text||':'||m.peer)
 GROUP BY 1,2 HAVING bool_and(ok IS TRUE) AND count(*)<=250
), picked AS (
 SELECT *,sum(n) OVER(ORDER BY n,page_id,peer) total FROM eligible
)
SELECT m.page_id page,m.tenant,m.peer,m.event_key key,row_to_json(i)::text line,
       m.received_at::text received
FROM picked g JOIN candidates m USING(page_id,peer)
JOIN public.veo_event_inbox i ON i.event_key=m.event_key AND i.page_id=m.page_id
WHERE g.total<=$1 ORDER BY m.page_id,m.peer,m.event_key`;
const invariant=`SELECT count(*)::int inbox,count(*) FILTER(WHERE status<>'done')::int pending,
 md5(string_agg(md5(row_to_json(i)::text),'' ORDER BY i.event_key) FILTER(WHERE status<>'done')) pending_checksum,
 (SELECT count(*) FROM public.contacts) contacts,(SELECT count(*) FROM public.veo_calendar_messages) calendar,
 (SELECT count(*) FROM public.veo_orders) orders FROM public.veo_event_inbox i`;
const source=async()=>rows(c,selection,[max,expanded,SHARD_OWNER]);
const snapshot=input=>sha(input.map(r=>[r.tenant,r.page,r.peer,sha(r.line)].join('/')).join('\n'));
function makeBatch(hash){
    return [hash.slice(0,8),hash.slice(8,12),'4'+hash.slice(13,16),'8'+hash.slice(17,20),hash.slice(20,32)].join('-');
}
const access={async rpc(name,args){
    assert.equal(name,'veo_shard_record');
    return {data:(await one(c,'SELECT public.veo_shard_record($1,$2,$3) AS result',
        [args.p_actor,args.p_page,args.p_key])).result};
}};
async function testReader(r){
    const actor=await one(c,`SELECT user_id FROM public.veo_accounts WHERE tenant_id=$1 AND active
        AND role='owner' AND public.veo_can_page(user_id,$2) LIMIT 1`,[r.tenant,r.page]);
    assert(actor);
    const line=await readShardedEvent(access,actor.user_id,r.page,r.key,AbortSignal.timeout(12000));
    assert(line===r.line);
}
async function verify(batch,records){
    const data=await rows(s,"SELECT encode(lookup,'hex') id,encode(sealed,'hex') body FROM veo_messages.history WHERE batch=$1",[batch]);
    assert.equal(data.length,records.length);
    const bodies=new Map(data.map(r=>[r.id,r.body]));
    for(const r of records)assert(codec.open(r.pointer,r.key,bodies.get(r.id))===r.line);
}
try {
    assert(Number.isInteger(max)&&max>0&&max<=10000);
    await Promise.all([c.connect(),s.connect()]);
    await requireOriginalHistory(s);
    report.phase='preflight';
    await beginMaintenance(c,[],report);
    await c.query("SET LOCAL timezone='UTC';SET LOCAL datestyle='ISO, MDY'");
    assert((await one(s,'SELECT id FROM veo_messages.identity')).id===SHARD_OWNER);
    assert((await one(c,`SELECT NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
        AND EXISTS(SELECT FROM veo_routing.destinations WHERE id=$1 AND NOT accepting) ready`,[SHARD_OWNER])).ready);
    assert((await one(c,`SELECT NOT EXISTS(SELECT FROM veo_routing.history h WHERE
        h.rows_verified<>(SELECT count(*) FROM veo_routing.offloaded o WHERE o.lane_id=h.lane_id))
        AND NOT EXISTS(SELECT FROM app_private.veo_event_archives WHERE state='staged')
        AND NOT EXISTS(SELECT FROM veo_routing.tickets)
        AND NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE status<>'completed') ok`)).ok);
    if(expanded)await c.query("SET LOCAL statement_timeout='30s'");
    report.expanded=expanded;
    report.phase='selection';
    const picked=await source(), fingerprint=snapshot(picked), batch=makeBatch(fingerprint);
    const lanes=new Map();
    const records=picked.map(r=>{
        const pointer={owner:SHARD_OWNER,tenant:r.tenant,page:r.page,batch,digest:sha(r.line)};
        const id=codec.lookup(pointer,r.key);
        const key=r.page+'/'+r.peer;
        const lane=lanes.get(key)||{page:r.page,tenant:r.tenant,peer:r.peer,n:0,through:r.received};
        lane.n++;
        if(r.received>lane.through)lane.through=r.received;
        lanes.set(key,lane);
        return {...r,pointer,id};
    });
    Object.assign(report,{fingerprint,events:picked.length,conversations:lanes.size,
        pages:new Set(picked.map(r=>r.page)).size,sourceBytes:picked.reduce((n,r)=>n+Buffer.byteLength(r.line),0)});
    if(!expected||!records.length){
        await c.query('ROLLBACK');report.phase='preview';
    }else{
        assert.equal(expected,'--commit='+fingerprint);
        verifyShardKeyBackup(Buffer.from(process.env.VEO_SHARD_02_DATA_KEY,'base64url'),SHARD_OWNER);
        const before=await one(c,invariant);
        report.phase='owner-write';
        await s.query("BEGIN;SET LOCAL lock_timeout='1s';SET LOCAL statement_timeout='12s'");
        for(let i=0;i<records.length;i+=200){
            const input=records.slice(i,i+200).map(r=>({id:r.id,body:codec.seal(r.id,r.line)}));
            await s.query(`INSERT INTO veo_messages.history(lookup,batch,sealed)
                SELECT decode(id,'hex'),$1,decode(body,'hex') FROM jsonb_to_recordset($2) x(id text,body text)
                ON CONFLICT(lookup) DO NOTHING`,[batch,JSON.stringify(input)]);
            if(i%1000===0)await c.query('SELECT 1');
        }
        report.phase='owner-readback';
        await verify(batch,records);
        await s.query('COMMIT');
        await verify(batch,records);
        report.phase='recheck';
        assert(fingerprint===snapshot(await source()));
        const input=JSON.stringify([...lanes.values()]);
        await c.query(`INSERT INTO veo_routing.pages(page_id,tenant_id)
            SELECT DISTINCT page,tenant FROM jsonb_to_recordset($1) x(page uuid,tenant uuid)
            ON CONFLICT(page_id) DO NOTHING`,[input]);
        await c.query(`INSERT INTO veo_routing.pool(page_id,owner_id)
            SELECT DISTINCT page,$2::uuid FROM jsonb_to_recordset($1) x(page uuid)
            ON CONFLICT DO NOTHING`,[input,SHARD_OWNER]);
        const saved=await c.query(`WITH data AS (
            SELECT * FROM jsonb_to_recordset($1) x(page uuid,tenant uuid,peer text,n integer,through timestamptz)
        ), created AS (
            INSERT INTO veo_routing.lanes(page_id,tenant_id,psid,owner_id)
            SELECT page,tenant,peer,$2 FROM data RETURNING page_id,psid,id
        ) INSERT INTO veo_routing.history(lane_id,batch,through_at,rows_verified)
          SELECT l.id,$3,d.through,d.n FROM created l JOIN data d ON d.page=l.page_id AND d.peer=l.psid`,
            [input,SHARD_OWNER,batch]);
        assert.equal(saved.rowCount,lanes.size);
        report.phase='api-read';
        const samples=[...new Map(records.map(r=>[r.page,r])).values()];
        for(const r of samples)await testReader(r);
        await c.query('SAVEPOINT access_test');
        await assert.rejects(access.rpc('veo_shard_record',{p_actor:'00000000-0000-4000-8000-000000000000',
            p_page:records[0].page,p_key:records[0].key}),e=>e.code==='42501');
        await c.query('ROLLBACK TO SAVEPOINT access_test');
        assert.deepEqual(await one(c,invariant),before);
        report.phase='publish';
        await c.query('COMMIT');
        for(const r of samples)await testReader(r);
        Object.assign(report,{phase:'verified',inbox:before.inbox,pending:before.pending,controlsUnchanged:true,
            apiSamples:samples.length,batch});
    }
} catch(e){
    report.error=e.code||e.name;report.position=e.position;
    if(e.code && /^[A-Z0-9]{5}$/.test(e.code))report.hint=e.routine;
    process.exitCode=1;
}finally{
    await Promise.allSettled([c.end(),s.end()]);
    console.log(JSON.stringify(report));
}
