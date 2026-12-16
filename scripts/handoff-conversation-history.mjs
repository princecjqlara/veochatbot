// Run only against the paused pair. The default mode rehearses the exact handoff and rolls back.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {maintenanceClient,beginMaintenance} from './lib/veo-paused-maintenance.mjs';
import {secondaryClient} from './lib/veo-second-database.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
import {schemaMigrationPlan,digest} from './lib/database-migration-safety.mjs';
import {backupHistory} from './lib/veo-handoff-backup.mjs';
import {historyCodec,readHistoryBatch,SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';

const step=schemaMigrationPlan().find(s=>s.name==='202612150026_veo_history_handoff.sql');
const ownerSql=readFileSync('database/conversation-shards/history-batch.sql','utf8').replaceAll('\r\n','\n').replace(/^(BEGIN|COMMIT);$/gm,'');
const db=maintenanceClient(),other=secondaryClient(),codec=historyCodec();
const rows=async(c,q,p)=>(await c.query(q,p)).rows;
const one=async(q,p)=>(await rows(db,q,p))[0];
const out={phase:'connect'};
const invariant=`SELECT count(*)::int inbox,count(*) FILTER(WHERE status<>'done')::int pending,
 md5(string_agg(md5(row_to_json(i)::text),'' ORDER BY i.event_key) FILTER(WHERE status<>'done')) pending_checksum,
 (SELECT count(*) FROM public.contacts) contacts,(SELECT count(*) FROM app_private.veo_calendar_messages_compact) calendar,
 (SELECT count(*) FROM public.veo_orders) orders,(SELECT count(*) FROM public.veo_payments) payments FROM public.veo_event_inbox i`;
const selectSource=`WITH chosen AS MATERIALIZED (
 SELECT DISTINCT l.page_id FROM veo_routing.history h JOIN veo_routing.lanes l ON l.id=h.lane_id
 WHERE l.owner_id=$1 AND NOT EXISTS(SELECT FROM veo_routing.offloaded o WHERE o.lane_id=h.lane_id)
), candidates AS MATERIALIZED (
 SELECT i.event_key,i.page_id,i.received_at,veo_routing.history_peer(i.payload) peer
 FROM public.veo_event_inbox i JOIN chosen USING(page_id)
 WHERE i.status='done' AND i.last_error IS NULL AND i.lease_until IS NULL AND i.payload<>'{}'
 AND i.occurred_at<now()-interval '7 days' AND i.received_at<now()-interval '7 days'
)
SELECT i.event_key key,l.id lane,l.psid peer,l.tenant_id tenant,l.page_id page,l.owner_id owner,
 h.batch,h.rows_verified n,row_to_json(i)::text line,p.fb_page_id fb,v.owner_id actor
 FROM candidates c JOIN veo_routing.lanes l ON c.page_id=l.page_id AND c.peer=l.psid
 JOIN veo_routing.history h ON h.lane_id=l.id AND c.received_at<=h.through_at
 JOIN public.pages p ON p.id=l.page_id AND p.veo_tenant_id=l.tenant_id AND p.veo_enabled
 JOIN public.veo_tenants v ON v.id=l.tenant_id
 JOIN public.veo_event_inbox i ON i.event_key=c.event_key
 JOIN public.contacts ct ON ct.page_id=l.page_id AND ct.psid=l.psid
 WHERE l.owner_id=$1 AND NOT EXISTS(SELECT FROM veo_routing.offloaded o WHERE o.lane_id=h.lane_id)
 AND coalesce(ct.last_interaction_at,'-infinity')<now()-interval '7 days'
 AND coalesce(ct.last_inbound_at,'-infinity')<now()-interval '7 days'
 AND NOT EXISTS(SELECT FROM public.veo_event_inbox q WHERE q.status<>'done' AND q.conversation_key=l.page_id::text||':'||l.psid)
 ORDER BY i.event_key COLLATE "C" LIMIT 10001`;
async function verifyOwner(records){
    for(let i=0;i<records.length;i+=500){
        const requests=[];
        const group=records.slice(i,i+500);
        for(let j=0;j<group.length;j+=25)requests.push(group.slice(j,j+25).map(({id,batch})=>({id,batch})));
        const data=await rows(other,`SELECT public.veo_read_sealed_batch($1,v) batch
            FROM jsonb_array_elements($2::jsonb) v`,[SHARD_OWNER,JSON.stringify(requests)]);
        const sealed=Object.assign({},...data.map(d=>d.batch));
        for(const r of group)assert(codec.open(r,r.key,sealed[r.id])===r.line);
        if(i%2000===0)await db.query('SELECT 1');
    }
}
async function prepareRecovery(records){
    const {restored,hash}=backupHistory(records.map(r=>({lane:r.lane,line:r.line})));
    out.backup=hash;
    assert.equal(restored.length,records.length);
    await db.query(`CREATE TEMP TABLE original (LIKE public.veo_event_inbox) ON COMMIT DROP;
        ALTER TABLE original ADD PRIMARY KEY(event_key);
        CREATE TEMP TABLE restore_map (event_key text PRIMARY KEY,lane_id bigint NOT NULL, proof bytea NOT NULL) ON COMMIT DROP`);
    for(let i=0;i<restored.length;i+=500){
        const input=restored.slice(i,i+500);
        await db.query(`WITH data AS MATERIALIZED (
            SELECT lane,line,json_populate_record(NULL::public.veo_event_inbox,line::json) e
            FROM jsonb_to_recordset($1) v(lane bigint,line text)
        ), inserted AS (INSERT INTO pg_temp.original SELECT (e).* FROM data)
        INSERT INTO pg_temp.restore_map SELECT (e).event_key,lane,sha256(convert_to(line,'UTF8')) FROM data`,
        [JSON.stringify(input)]);
    }
    const matched=await one(`SELECT count(*)::int n FROM pg_temp.original r JOIN pg_temp.restore_map m USING(event_key)
        JOIN public.veo_event_inbox i USING(event_key)
        WHERE row_to_json(i)::text=row_to_json(r)::text AND m.proof=sha256(convert_to(row_to_json(r)::text,'UTF8'))`);
    assert.equal(matched.n,records.length);
    out.restored=matched.n;
}
const insert=`WITH data AS MATERIALIZED (
    SELECT r.*,m.lane_id,m.proof,app_private.veo_report_messages(r.payload) msgs
    FROM pg_temp.original r JOIN pg_temp.restore_map m USING(event_key)
) INSERT INTO veo_routing.offloaded(event_key,lane_id,fingerprint,occurred_at,received_at,outbound,evidence)
 SELECT d.event_key,d.lane_id,d.proof,d.occurred_at,d.received_at,
    CASE WHEN jsonb_array_length(d.msgs)=1 THEN d.msgs#>>'{0,s}'=p.fb_page_id END,
    coalesce(d.msgs#>>'{0,s}'=l.psid AND nullif(d.msgs#>>'{0,t}','') IS NOT NULL,false)
 FROM data d JOIN veo_routing.lanes l ON l.id=d.lane_id AND l.page_id=d.page_id
 JOIN public.pages p ON p.id=d.page_id AND p.veo_tenant_id=l.tenant_id AND p.veo_enabled
 WHERE d.payload#>>'{entry,0,id}'=p.fb_page_id AND l.psid=veo_routing.history_peer(d.payload)
 AND (jsonb_array_length(d.msgs)=0 OR (jsonb_array_length(d.msgs)=1
 AND d.event_key=p.fb_page_id||CASE WHEN d.payload#>'{entry,0,messaging}' IS NULL THEN ':standby:' ELSE ':messaging:' END||(d.msgs#>>'{0,m}')))`;
try{
    assert(process.argv.length<=3);
    await Promise.all([db.connect(),other.connect()]);
    const installed=(await one("SELECT to_regclass('veo_routing.offloaded') IS NOT NULL ok")).ok;
    out.phase='preflight';
    await beginMaintenance(db,installed?[]:[step.name],out);
    await db.query("SET LOCAL timezone='UTC';SET LOCAL datestyle='ISO, MDY';SET LOCAL idle_in_transaction_session_timeout='60s'");
    assert((await one(`SELECT NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
        AND NOT EXISTS(SELECT FROM veo_routing.tickets)
        AND NOT EXISTS(SELECT FROM app_private.veo_event_archives WHERE state='staged')
        AND NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE status<>'completed')
        AND EXISTS(SELECT FROM veo_routing.destinations WHERE id=$1 AND NOT accepting) ok`,[SHARD_OWNER])).ok);
    await other.query("BEGIN;SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='10s';SET LOCAL idle_in_transaction_session_timeout='75s'");
    assert((await rows(other,'SELECT id FROM veo_messages.identity'))[0].id===SHARD_OWNER);
    out.phase='install';
    const exists=(await rows(other,"SELECT to_regprocedure('public.veo_read_sealed_batch(uuid,jsonb)') IS NOT NULL ok"))[0].ok;
    if(!exists)await other.query(ownerSql);
    assert((await rows(other,`SELECT NOT has_function_privilege('anon','public.veo_read_sealed_batch(uuid,jsonb)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.veo_read_sealed_batch(uuid,jsonb)','EXECUTE')
        AND has_function_privilege('service_role','public.veo_read_sealed_batch(uuid,jsonb)','EXECUTE') ok`))[0].ok);
    if(!installed){
        await db.query(step.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
            [step.name,step.sha256,RESTORED_PROJECT]);
    }
    assert((await one(`SELECT NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) u
        WHERE has_table_privilege(u,'veo_routing.offloaded','SELECT')
           OR has_table_privilege(u,'veo_routing.cold_records','SELECT')) ok`)).ok);
    out.phase='select';
    const records=await rows(db,selectSource,[SHARD_OWNER]);
    assert(records.length<=10000);
    const lanes=new Map(),samples=new Map();
    for(const r of records){
        r.id=codec.lookup(r,r.key);
        r.digest=digest(r.line);
        lanes.set(r.lane,(lanes.get(r.lane)||0)+1);
        if(!samples.has(r.page) && JSON.parse(r.line).payload.entry[0].messaging?.[0]?.message)samples.set(r.page,r);
    }
    assert(records.every(r=>r.n===lanes.get(r.lane)));
    const counts=await one(`SELECT coalesce(sum(rows_verified),0)::int expected FROM veo_routing.history h
        JOIN veo_routing.lanes l ON l.id=h.lane_id WHERE l.owner_id=$1
        AND NOT EXISTS(SELECT FROM veo_routing.offloaded o WHERE o.lane_id=l.id)`,[SHARD_OWNER]);
    assert.equal(counts.expected,records.length);
    assert.equal(samples.size,new Set(records.map(r=>r.page)).size);
    const hash=digest(JSON.stringify([step.sha256,digest(ownerSql),records.map(r=>[r.id,r.lane,r.digest])]));
    Object.assign(out,{hash,events:records.length,lanes:lanes.size});
    const commit=process.argv[2]==='--commit='+hash;
    assert(!process.argv[2]||commit);
    if(!records.length){
        assert(installed);
        out.phase='nothing-remaining';
        await db.query('ROLLBACK');await other.query('ROLLBACK');
    }else{
        out.phase='readback';
        await other.query('LOCK TABLE veo_messages.history IN SHARE MODE; SET LOCAL ROLE service_role');
        await verifyOwner(records);
        out.phase='restore';
        const before=await one(invariant);
        await prepareRecovery(records);
        out.phase='owner-release';
        if(commit){
            await other.query('COMMIT');
            await other.query("BEGIN;SET LOCAL lock_timeout='500ms';LOCK TABLE veo_messages.history IN SHARE MODE; SET LOCAL ROLE service_role");
            await verifyOwner(records);
            for(const r of samples.values()){
                let ok=false;
                for(let i=0;i<3&&!ok;i++){
                    try{
                        const [row]=await readHistoryBatch([{...r,seq:'history:'+r.key}],AbortSignal.timeout(6000));
                        ok=row.event.p_key===r.key;
                    }catch{await sleep(1200);}
                }
                assert(ok);
            }
        }
        out.phase='lock';
        await db.query(`LOCK TABLE public.veo_event_inbox,public.conversation_export_jobs,veo_routing.lanes,
           veo_routing.history,veo_routing.offloaded,public.pages,public.contacts IN SHARE ROW EXCLUSIVE MODE`);
        assert((await one(`SELECT NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE status<>'completed')
           AND NOT EXISTS(SELECT FROM app_private.veo_event_archives WHERE state='staged')
           AND NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
           AND NOT EXISTS(SELECT FROM veo_routing.tickets) ok`)).ok);
        const recheck=await rows(db,selectSource,[SHARD_OWNER]);
        assert(recheck.length===records.length && recheck.every((r,i)=>r.line===records[i].line &&
            r.lane===records[i].lane && r.batch===records[i].batch && r.tenant===records[i].tenant));
        out.phase='index';
        const size=async()=>Number((await one("SELECT pg_total_relation_size('veo_routing.offloaded') n")).n);
        const prior=await size();
        assert.equal((await db.query(insert)).rowCount,records.length);
        out.indexBytes=await size()-prior;
        out.phase='handoff';
        const removed=await db.query(`DELETE FROM public.veo_event_inbox i USING pg_temp.restore_map r,veo_routing.offloaded o
            WHERE i.event_key=r.event_key AND o.event_key=i.event_key AND o.lane_id=r.lane_id AND o.fingerprint=r.proof
              AND i.status='done' AND i.last_error IS NULL AND i.lease_until IS NULL
              AND sha256(convert_to(row_to_json(i)::text,'UTF8'))=o.fingerprint`);
        assert.equal(removed.rowCount,records.length);
        out.phase='export-parity';
        const reports=await rows(db,`WITH pages AS (SELECT page_id,min(occurred_at) lo,max(occurred_at) hi FROM pg_temp.original GROUP BY page_id)
            SELECT h.event_key key,h.msgs#>'{0,route}' route,
              (h.occurred_at=o.occurred_at AND jsonb_array_length(h.msgs)=jsonb_array_length(s.messages)
              AND (h.msgs='[]' OR (h.msgs#>>'{0,s}'=s.messages#>>'{0,s}' AND h.msgs#>>'{0,r}'=s.messages#>>'{0,r}'))) ok
            FROM pages p CROSS JOIN LATERAL app_private.veo_report_history(p.page_id,now(),p.lo,p.hi) h
            JOIN pg_temp.original o ON o.event_key=h.event_key AND o.page_id=p.page_id
            CROSS JOIN LATERAL (SELECT app_private.veo_report_messages(o.payload) messages) s`);
        assert.equal(reports.length,records.length);
        const byKey=new Map(records.map(r=>[r.key,r]));
        for(const {key,route,ok} of reports){
            const r=byKey.get(key);
            assert(ok && r);
            if(route)assert(route.digest===r.digest && route.batch===r.batch && route.key===key && route.peer===r.peer
                && route.page===r.page && route.tenant===r.tenant && route.owner===r.owner);
            byKey.delete(key);
        }
        assert.equal(byKey.size,0);
        out.phase='readers';
        for(const r of samples.values()){
            const ptr=(await one('SELECT public.veo_shard_record($1,$2,$3) ptr',[r.actor,r.page,r.key])).ptr;
            assert(ptr.digest===r.digest && ptr.batch===r.batch);
            const {payload,occurred_at}=JSON.parse(r.line);
            const event={p_key:r.key,p_at:occurred_at,p_payload:payload,p_fb_page:r.fb};
            assert.deepEqual((await one("SELECT public.veo_conversation_queue('reserve',$1) actual",[JSON.stringify([event])])).actual,[]);
            assert((await one('SELECT public.veo_ingest_event($1,$2,$3,$4) ok',[r.fb,r.key,occurred_at,payload])).ok);
            assert(!(await one('SELECT EXISTS(SELECT FROM public.veo_event_inbox WHERE event_key=$1) dup',[r.key])).dup);
        }
        out.phase='invariant';
        const after=await one(invariant);
        assert.deepEqual(after,{...before,inbox:before.inbox-records.length});
        out.phase='publish';
        await db.query(commit?'COMMIT':'ROLLBACK');
        await other.query('ROLLBACK');
        assert.deepEqual(await one(invariant),commit?after:before);
        Object.assign(out,{phase:commit?'committed':'rehearsed',pending:after.pending,inboxBefore:before.inbox,
            inboxAfter:after.inbox,reportRows:reports.length,checkedPages:samples.size});
    }
}catch(e){
    out.error=e.code||e.name;
    out.routine=e.routine;
    out.position=e.position||e.internalPosition;
    out.line=e.stack?.match(/handoff-conversation-history\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
}finally{
    await Promise.allSettled([db.end(),other.end()]);
    console.log(JSON.stringify(out));
}
