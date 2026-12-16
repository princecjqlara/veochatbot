import assert from 'node:assert/strict';
import {maintenanceClient,beginMaintenance} from './lib/veo-paused-maintenance.mjs';
import {schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';

const db=maintenanceClient();
const step=schemaMigrationPlan().find(s=>s.name==='202612150023_veo_empty_financial_profiles.sql');
const out={phase:'connect',hash:step.sha256};
const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
const profileCheck=`WITH customers AS (
    SELECT contact_id FROM public.veo_orders
    UNION SELECT contact_id FROM public.veo_closed_deals WHERE voided_at IS NULL
), profiles AS MATERIALIZED (
    SELECT public.veo_customer_route(a.user_id,c.id,false) route,c.id
    FROM customers JOIN public.contacts c ON customers.contact_id=c.id
    JOIN public.pages p ON c.page_id=p.id
    JOIN LATERAL (SELECT user_id FROM public.veo_accounts WHERE active AND role='owner'
      AND tenant_id=p.veo_tenant_id AND public.veo_can_page(user_id,p.id) LIMIT 1) a ON true
) SELECT count(*)::int n,md5(string_agg(route::text,'' ORDER BY id)) fingerprint FROM profiles`;
const samples=`WITH candidates AS MATERIALIZED (
    SELECT c.id,p.veo_tenant_id tenant,r.owner_id,c.page_id
    FROM public.contacts c JOIN public.pages p ON p.id=c.page_id AND p.veo_enabled
    CROSS JOIN LATERAL veo_routing.customer(p.veo_tenant_id,c.page_id,c.psid) r
    WHERE NOT EXISTS(SELECT FROM public.veo_orders o WHERE o.contact_id=c.id)
      AND NOT EXISTS(SELECT FROM public.veo_closed_deals d WHERE d.contact_id=c.id AND d.voided_at IS NULL)
    ORDER BY c.id LIMIT 128
), tested AS MATERIALIZED (
    SELECT public.veo_customer_route(a.user_id,c.id,false) route,c.owner_id
    FROM candidates c
    JOIN LATERAL (SELECT user_id FROM public.veo_accounts WHERE active AND role='owner'
       AND tenant_id=c.tenant AND public.veo_can_page(user_id,c.page_id) LIMIT 1) a ON true
) SELECT count(*)::int n,count(*) FILTER(WHERE owner_id IS NOT NULL)::int remote,
    count(*) FILTER(WHERE route->>'empty'='true' AND (route->>'body')::jsonb=
      '{"orders":[],"payments":[],"closed_deals":[]}'::jsonb AND (route->>'owner')::uuid IS NOT DISTINCT FROM owner_id)::int correct
FROM tested`;
try{
    const commit=process.argv[2]==='--commit='+step.sha256;
    assert(!process.argv[2]||commit);
    await db.connect();
    const installed=(await one('SELECT EXISTS(SELECT FROM app_private.veobot_project_migrations WHERE filename=$1) ok',[step.name])).ok;
    out.phase='preflight';
    await beginMaintenance(db,installed?[]:[step.name],out);
    out.phase='compare';
    const before=await one(profileCheck);
    if(!installed){
        await db.query(step.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
            [step.name,step.sha256,RESTORED_PROJECT]);
    }
    assert.deepEqual(await one(profileCheck),before);
    const result=await one(samples);
    assert(result.n>0 && result.correct===result.n && result.remote>0 && result.remote<result.n);
    await db.query('SAVEPOINT verify_access');
    await assert.rejects(db.query('SELECT public.veo_customer_route(gen_random_uuid(),(SELECT id FROM public.contacts LIMIT 1),false)'),
        e=>e.code==='42501');
    await db.query('ROLLBACK TO SAVEPOINT verify_access');
    await db.query(commit?'COMMIT':'ROLLBACK');
    if(commit)assert.deepEqual(await one(samples),result);
    Object.assign(out,{phase:commit?'committed':'rehearsed',profilesMatched:before.n,denied:true,samples:result});
}catch(e){
    out.error=e.code||e.name;
    out.routine=e.routine;
    process.exitCode=1;
}finally{
    await db.end();
    console.log(JSON.stringify(out));
}
