import assert from 'node:assert/strict';
import { maintenanceClient,beginMaintenance } from './lib/veo-paused-maintenance.mjs';
import { schemaMigrationPlan } from './lib/database-migration-safety.mjs';
import { RESTORED_PROJECT } from './lib/veo-restored-baseline.mjs';
import { SHARD_OWNER } from '../src/lib/veo-shard-history.mjs';
import { secondaryClient } from './lib/veo-second-database.mjs';

const step=schemaMigrationPlan().find(s=>s.name==='202612150021_veo_shared_customer_routing.sql');
const db=maintenanceClient(), owner=secondaryClient(), out={phase:'connect',hash:step.sha256};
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
try{
    const commit=process.argv[2]==='--commit='+step.sha256;
    assert(!process.argv[2] || commit);
    await Promise.all([db.connect(),owner.connect()]);
    assert((await owner.query('SELECT id FROM veo_messages.identity')).rows[0]?.id===SHARD_OWNER);
    const installed=(await one("SELECT to_regprocedure('veo_routing.assign_bucket(integer,bigint,uuid)') IS NOT NULL ok")).ok;
    out.phase='preflight';
    await beginMaintenance(db,installed?[]:[step.name],out);
    const before=await one(baseline);
    assert.equal(Number(before.enabled),0);
    assert.equal(Number(before.tickets),0);
    out.phase='install';
    if(!installed){
        await db.query(step.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES ($1,$2,$3)',
            [step.name,step.sha256,RESTORED_PROJECT]);
    }
    const state=await one(`SELECT (SELECT count(*)=1024 FROM veo_routing.buckets) complete,
        (SELECT count(*) FROM veo_routing.lanes l CROSS JOIN LATERAL veo_routing.customer(l.tenant_id,l.page_id,l.psid) r
           WHERE l.owner_id IS DISTINCT FROM r.owner_id OR NOT r.pinned) mismatches,
        position('veo_routing.slot(tenant,pg,peer_id)' in pg_get_functiondef('veo_routing.reserve(jsonb)'::regprocedure))>0 linked,
        NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) u
            WHERE has_function_privilege(u,'veo_routing.assign_bucket(integer,bigint,uuid)','EXECUTE')) private`);
    assert(state.complete && state.linked && state.private && !Number(state.mismatches));
    out.phase='reassignment-test';
    await db.query('SAVEPOINT simulation');
    const bucket=await one(`SELECT b.slot,b.generation,l.tenant_id,l.page_id,l.psid,l.owner_id
        FROM veo_routing.lanes l JOIN veo_routing.buckets b ON b.slot=veo_routing.slot(l.tenant_id,l.page_id,l.psid)
        WHERE b.owner_id=$1 AND l.owner_id=$1 LIMIT 1`,[SHARD_OWNER]);
    assert(bucket);
    await db.query("SELECT veo_routing.assign_bucket($1,$2,NULL)",[bucket.slot,bucket.generation]);
    const pinned=await one('SELECT * FROM veo_routing.customer($1,$2,$3)',[bucket.tenant_id,bucket.page_id,bucket.psid]);
    assert(pinned.pinned && pinned.owner_id===SHARD_OWNER && Number(pinned.generation)===Number(bucket.generation)+1);
    await assert.rejects(db.query('SELECT veo_routing.assign_bucket($1,$2,$3)',[bucket.slot,bucket.generation,SHARD_OWNER]),e=>e.code==='P0002');
    await db.query('ROLLBACK TO SAVEPOINT simulation');
    assert.deepEqual(await one(baseline),before);
    out.phase='commit';
    await db.query(commit?'COMMIT':'ROLLBACK');
    out.phase='verify-after-transaction';
    assert.deepEqual(await one(baseline),before);
    Object.assign(out,{phase:commit?'committed':'rehearsed',pinned:before.pinned,pending:before.pending,
        activePages:before.enabled,staleRejected:true,unchanged:true});
} catch(e){
    out.error=e.code||e.name;
    out.routine=e.routine;
    process.exitCode=1;
} finally{
    await Promise.allSettled([db.end(),owner.end()]);
    console.log(JSON.stringify(out));
}
