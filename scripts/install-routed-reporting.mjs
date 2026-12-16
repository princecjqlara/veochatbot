import assert from 'node:assert/strict';
import { maintenanceClient,beginMaintenance } from './lib/veo-paused-maintenance.mjs';
import { schemaMigrationPlan } from './lib/database-migration-safety.mjs';
import { RESTORED_PROJECT } from './lib/veo-restored-baseline.mjs';
import { SHARD_OWNER } from '../src/lib/veo-shard-history.mjs';
import { secondaryClient } from './lib/veo-second-database.mjs';

import { createHash } from 'node:crypto';
const steps=schemaMigrationPlan().filter(s=>/^20261215002[45]_/.test(s.name));
assert.equal(steps.length,2);
const hash=createHash('sha256').update(JSON.stringify(steps.map(s=>s.sha256))).digest('hex');
const db=maintenanceClient(), owner=secondaryClient(), out={phase:'connect',hash};
const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
const baseline=`SELECT
 (SELECT md5(string_agg(slot||':'||coalesce(owner_id::text,'local')||':'||generation,',' ORDER BY slot)) FROM veo_routing.buckets) directory,
 (SELECT count(*) FROM veo_routing.lanes) pinned,
 (SELECT count(*) FROM veo_routing.tickets) tickets,
 (SELECT count(*) FROM veo_routing.pages WHERE route_writes) enabled,
 (SELECT count(*) FROM public.veo_event_inbox WHERE status<>'done') pending,
 (SELECT md5(string_agg(md5(jsonb_build_array(i.event_key,i.page_id,i.payload,i.status,i.attempts,
    i.last_error,i.conversation_key,extract(epoch FROM i.occurred_at),extract(epoch FROM i.lease_until),
    extract(epoch FROM i.received_at),extract(epoch FROM i.next_attempt_at))::text),'' ORDER BY event_key))
    FROM public.veo_event_inbox i WHERE status<>'done') pending_digest`;
const remoteCount=async()=>(await owner.query('SELECT count(*) FROM veo_messages.inbox')).rows[0].count;
try{
    const commit=process.argv[2]==='--commit='+hash;
    assert(process.argv.length===2 || (process.argv.length===3 && commit));
    await Promise.all([db.connect(),owner.connect()]);
    assert((await owner.query('SELECT id FROM veo_messages.identity')).rows[0]?.id===SHARD_OWNER);
    assert.equal(await remoteCount(),'0');
    const installed=(await one("SELECT to_regclass('veo_routing.messages') IS NOT NULL ok")).ok;
    out.phase='preflight';
    await beginMaintenance(db,installed?[]:steps.map(s=>s.name),out);
    const before=await one(baseline);
    assert.equal(before.enabled,'0');
    assert.equal(before.tickets,'0');
    if(!installed) for(const step of steps){
        out.phase=step.name;
        await db.query(step.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES ($1,$2,$3)',
            [step.name,step.sha256,RESTORED_PROJECT]);
    }
    out.phase='verify';
    assert((await one(`SELECT NOT EXISTS(SELECT FROM veo_routing.messages)
        AND NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated']) u
          WHERE has_function_privilege(u,'public.veo_recoverable_routes(uuid)','EXECUTE'))
        AND NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated']) u
          WHERE has_function_privilege(u,'public.veo_routed_message(uuid,uuid,text)','EXECUTE'))
        AND has_function_privilege('service_role','public.veo_routed_message(uuid,uuid,text)','EXECUTE')
        AND has_function_privilege('service_role','public.veo_recoverable_routes(uuid)','EXECUTE')
        AND NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated']) u WHERE has_function_privilege(u,'public.veo_routing_work_due()','EXECUTE'))
        AND NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) u
          WHERE has_table_privilege(u,'veo_routing.messages','SELECT')
             OR has_table_privilege(u,'veo_routing.report_messages','SELECT'))
        AND NOT EXISTS(SELECT FROM pg_trigger WHERE NOT tgisinternal
            AND tgrelid IN ('public.veo_contact_demographics'::regclass,'veo_routing.tickets'::regclass))
        AS ok`)).ok);
    await db.query('SAVEPOINT simulation');
    // Control evidence only. No live owner call, event processing or queue sequence allocation.
    out.phase='simulation';
    const lane=await one(`SELECT l.id,l.page_id,p.fb_page_id,d.contact_id,v.owner_id,
        gen_random_uuid() probe, gen_random_uuid() claim
        FROM veo_routing.lanes l JOIN public.pages p ON l.page_id=p.id AND p.veo_enabled AND p.veo_tenant_id=l.tenant_id
        JOIN public.veo_tenants v ON v.id=l.tenant_id
        JOIN public.contacts c ON c.page_id=p.id AND c.psid=l.psid
        JOIN public.veo_contact_demographics d ON d.contact_id=c.id AND d.status<>'processing'
        WHERE l.owner_id=$1 AND public.veo_can_page(v.owner_id,p.id) LIMIT 1`,[SHARD_OWNER]);
    assert(lane);
    const key=lane.fb_page_id+':messaging:'+lane.probe;
    const status=async()=>(await one(`SELECT (v->>'pending')::int n FROM
        jsonb_array_elements(public.veo_collection_status($1)) v WHERE v->>'page_id'=$2`,
        [lane.owner_id,lane.page_id])).n;
    const pending=await status();
    await db.query(`INSERT INTO veo_routing.tickets(seq,lane_id,event_key,fingerprint,retry_read_at)
        OVERRIDING SYSTEM VALUE SELECT -n,$1,$2||n,sha256(''::bytea),now() FROM generate_series(1,6) n`,[lane.id,key]);
    await db.query('SET LOCAL ROLE service_role');
    assert((await one('SELECT public.veo_routing_work_due() ok')).ok);
    const recover=async()=>(await one('SELECT jsonb_array_length(public.veo_recoverable_routes($1)) n',[SHARD_OWNER])).n;
    assert.equal(await recover(),5);
    assert.equal(await recover(),1);
    assert.equal(await recover(),0);
    assert(!(await one('SELECT public.veo_routing_work_due() ok')).ok);
    assert.equal(await status(),pending+6);
    await db.query('RESET ROLE');
    out.phase='report-cutoff';
    await db.query(`INSERT INTO veo_routing.messages(event_key,lane_id,seq,fingerprint,occurred_at,received_at,outbound,has_mid,evidence)
        VALUES($1,$2,-7,sha256(''::bytea),now(),now(),false,true,true)`,[key,lane.id]);
    const visible=async seconds=>(await one(`SELECT count(*) n FROM app_private.veo_report_history(
        $1,now()+interval '1 second'*$2,now(),now()) WHERE event_key=$3 AND msgs#>>'{0,route,key}'=$3
        AND msgs#>>'{0,route,owner}'=$4 AND msgs#>>'{0,t}' IS NULL`,[lane.page_id,seconds,key,SHARD_OWNER])).n;
    assert.equal(await visible(0),'1');
    assert.equal(await visible(-1),'0');
    assert.equal(await status(),pending+6);
    await db.query('SET LOCAL ROLE service_role');
    assert((await one(`SELECT public.veo_routed_message($1,$2,$3)#>>'{route,key}'=$3 ok`,
        [lane.owner_id,lane.page_id,key])).ok);
    await db.query('SAVEPOINT denied');
    await assert.rejects(db.query('SELECT public.veo_routed_message(gen_random_uuid(),$1,$2)',[lane.page_id,key]),
        e=>e.code==='42501');
    await db.query('ROLLBACK TO SAVEPOINT denied');
    await db.query('RESET ROLE');
    out.phase='report-claim';
    await db.query(`UPDATE public.veo_contact_demographics SET claim_token=$2,status='processing',lease_until=now()+interval '1 minute'
        WHERE contact_id=$1 AND status<>'processing'`,[lane.contact_id,lane.claim]);
    assert((await one(`SELECT EXISTS(SELECT FROM jsonb_array_elements(
        public.veo_demographic_sources($1,$2)->'messages') m WHERE m#>>'{route,key}'=$3
        AND m->>'id'=$4 AND m->>'text' IS NULL)
        AND public.veo_demographic_sources($1,gen_random_uuid()) IS NULL AS ok`,
        [lane.contact_id,lane.claim,key,lane.probe])).ok);
    await db.query('ROLLBACK TO SAVEPOINT simulation');
    out.phase='guard';
    assert.deepEqual(await one(baseline),before);
    assert.equal((await one('SELECT count(*) FROM veo_routing.messages')).count,'0');
    assert.equal(await remoteCount(),'0');
    await db.query(commit?'COMMIT':'ROLLBACK');
    out.phase='verify-after-transaction';
    assert.deepEqual(await one(baseline),before);
    assert.equal((await one("SELECT to_regclass('veo_routing.messages') IS NOT NULL ok")).ok,installed||commit);
    Object.assign(out,{phase:commit?'committed':'rehearsed',installed:installed||commit,pinned:before.pinned,pending:before.pending,
        activePages:before.enabled,cutoff:true,claim:true,retry:true,unchanged:true});
} catch(e){
    out.error=e.code||e.name;
    out.routine=e.routine;
    out.position=e.position||e.internalPosition;
    out.line=e.stack?.match(/install-routed-reporting\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
} finally{
    await Promise.allSettled([db.end(),owner.end()]);
    console.log(JSON.stringify(out));
}
