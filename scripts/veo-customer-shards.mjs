// Pinned two-project deployment. Default is a full transactional rehearsal.
// The owner commits first. A failed Core publication can be retried unchanged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {maintenanceClient,beginMaintenance} from './lib/veo-paused-maintenance.mjs';
import {secondaryClient} from './lib/veo-second-database.mjs';
import {verifyShardKeyBackup} from './lib/veo-local-recovery.mjs';
import {schemaMigrationPlan,digest} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
import {SHARD_OWNER,SHARD_PROJECT} from '../src/lib/veo-shard-history.mjs';
import {customerCodec} from '../src/lib/veo-customer-shards.mjs';

const core=maintenanceClient(),owner=secondaryClient();
const migration=schemaMigrationPlan().find(s=>s.name==='202612150020_veo_virtual_customers.sql');
const secondary=fs.readFileSync('database/conversation-shards/customer.sql','utf8')
    .replaceAll('\r\n','\n').replace(/^(BEGIN|COMMIT);$/gm,'');
const fingerprint=digest(JSON.stringify([RESTORED_PROJECT,SHARD_PROJECT,SHARD_OWNER,migration.sha256,secondary,'512-1023']));
const commit=process.argv[2]==='--commit='+fingerprint;
const result={phase:'connect',fingerprint};
const one=async(db,q,args)=>(await db.query(q,args)).rows[0];
const controls=`SELECT (SELECT count(*) FROM public.contacts) contacts,
 (SELECT count(*) FROM public.veo_orders) orders,(SELECT count(*) FROM public.veo_payments) payments,
 (SELECT count(*) FROM public.veo_closed_deals WHERE voided_at IS NULL) deals,
 (SELECT count(*) FROM public.veo_salary_days) salary_days,
 (SELECT count(*) FROM public.veo_event_inbox WHERE status<>'done') pending,
 (SELECT md5(string_agg(md5(row_to_json(o)::text),'' ORDER BY o.id)) FROM public.veo_orders o) order_proof,
 (SELECT md5(string_agg(md5(row_to_json(p)::text),'' ORDER BY p.id)) FROM public.veo_payments p) payment_proof,
 (SELECT md5(string_agg(md5(row_to_json(d)::text),'' ORDER BY d.id)) FROM public.veo_closed_deals d) deal_proof`;
try {
    assert(!process.argv[2]||commit);
    await Promise.all([core.connect(),owner.connect()]);
    result.phase='preflight';
    const installed=(await one(core,"SELECT to_regclass('veo_routing.buckets') IS NOT NULL ok")).ok;
    await beginMaintenance(core,installed?[]:[migration.name],result);
    await core.query("SET LOCAL timezone='UTC';SET LOCAL datestyle='ISO, MDY'");
    assert.equal((await one(owner,'SELECT id FROM veo_messages.identity')).id,SHARD_OWNER);
    assert((await one(core,`SELECT EXISTS(SELECT FROM veo_routing.destinations WHERE id=$1 AND NOT accepting)
        AND NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes) ok`,[SHARD_OWNER])).ok);
    verifyShardKeyBackup(Buffer.from(process.env.VEO_SHARD_02_DATA_KEY,'base64url'),SHARD_OWNER);
    const before=await one(core,controls);
    result.phase='secondary schema';
    await owner.query("BEGIN; SET LOCAL statement_timeout='12s'; SET LOCAL lock_timeout='500ms'; SET LOCAL idle_in_transaction_session_timeout='45s'");
    if(!(await one(owner,"SELECT to_regclass('veo_messages.customer_profiles') IS NOT NULL ok")).ok){
        await owner.query(secondary);
        await owner.query('CREATE TABLE veo_messages.customer_install(receipt text PRIMARY KEY)');
        await owner.query('INSERT INTO veo_messages.customer_install VALUES($1)',[fingerprint]);
    }
    assert((await one(owner,`SELECT EXISTS(SELECT FROM veo_messages.customer_install WHERE receipt=$1)
        AND NOT has_function_privilege('anon','public.veo_customer_projection(uuid,text,text,text,text)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.veo_customer_projection(uuid,text,text,text,text)','EXECUTE')
        AND has_function_privilege('service_role','public.veo_customer_projection(uuid,text,text,text,text)','EXECUTE') ok`,[fingerprint])).ok);
    result.phase='core schema';
    if(!installed){
        await core.query(migration.sql);
        await core.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
            [migration.name,migration.sha256,RESTORED_PROJECT]);
        await core.query('UPDATE veo_routing.buckets SET owner_id=$1 WHERE slot>=512',[SHARD_OWNER]);
    }
    assert((await one(core,`SELECT (SELECT count(*)=1024 AND count(*) FILTER(WHERE owner_id=$1)=512
        AND count(*) FILTER(WHERE owner_id IS NULL)=512 FROM veo_routing.buckets)
        AND NOT has_function_privilege('anon','public.veo_customer_route(uuid,uuid,boolean)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.veo_customer_route(uuid,uuid,boolean)','EXECUTE')
        AND has_function_privilege('service_role','public.veo_customer_route(uuid,uuid,boolean)','EXECUTE') ok`,[SHARD_OWNER])).ok);
    result.phase='membership';
    const totals=await one(core,`SELECT count(*)::int clients,count(*) FILTER(WHERE r.owner_id IS NULL)::int local,
        count(*) FILTER(WHERE r.owner_id=$1)::int remote,count(*) FILTER(WHERE r.pinned)::int pinned
        FROM public.contacts c JOIN public.pages p ON c.page_id=p.id
        CROSS JOIN LATERAL veo_routing.customer(p.veo_tenant_id,c.page_id,c.psid) r`,[SHARD_OWNER]);
    assert(totals.clients===Number(before.contacts) && totals.local+totals.remote===totals.clients);
    assert((await one(core,`SELECT NOT EXISTS(SELECT FROM veo_routing.lanes l
        CROSS JOIN LATERAL veo_routing.customer(l.tenant_id,l.page_id,l.psid) r
        WHERE NOT r.pinned OR l.owner_id IS DISTINCT FROM r.owner_id) ok`)).ok);
    Object.assign(result,totals);
    result.phase='customer financial parity';
    const people=(await core.query(`WITH involved AS (
        SELECT contact_id FROM public.veo_orders UNION SELECT contact_id FROM public.veo_closed_deals WHERE voided_at IS NULL
    ) SELECT public.veo_customer_route(a.user_id,c.id,true) route
      FROM involved i JOIN public.contacts c ON c.id=i.contact_id JOIN public.pages p ON p.id=c.page_id
      JOIN LATERAL(SELECT user_id FROM public.veo_accounts WHERE active AND role='owner'
        AND tenant_id=p.veo_tenant_id AND public.veo_can_page(user_id,p.id) LIMIT 1) a ON true`)).rows.map(r=>r.route);
    const feeds=[],proofs=[],counts=[0,0,0],remote=[0,0,0];
    for(const route of people){
        const data=JSON.parse(route.body);
        const ids=new Set(data.orders.map(o=>o.id));
        assert(data.orders.every(o=>o.contact_id===route.customer && o.page_id===route.page && o.tenant_id===route.tenant));
        assert(data.payments.every(p=>p.page_id===route.page && ids.has(p.order_id)));
        for(const [i,records] of [data.orders,data.payments,data.closed_deals].entries()){
            counts[i]+=records.length;
            if(route.owner)remote[i]+=records.length;
        }
        proofs.push(route.body);
        if(!route.owner)continue;
        const codec=customerCodec(route);
        feeds.push({route,codec,body:codec.seal(route.body)});
    }
    assert.deepEqual(counts,[before.orders,before.payments,before.deals].map(Number));
    // Compare both directions using exact PostgreSQL JSONB, including bigint amounts.
    const parity=await one(core,`WITH bodies AS (SELECT value::jsonb b FROM jsonb_array_elements_text($1)),
        original AS (SELECT 'o' k,to_jsonb(o) d FROM public.veo_order_facts o
            UNION ALL SELECT 'p',to_jsonb(p) FROM public.veo_payments p
            UNION ALL SELECT 'd',to_jsonb(d) FROM (SELECT id,order_id,amount_minor,currency,occurred_at,verified_payment_id,seller_id
                FROM public.veo_closed_deals WHERE voided_at IS NULL) d),
        routed AS (SELECT 'o' k,jsonb_array_elements(b->'orders') d FROM bodies
            UNION ALL SELECT 'p',jsonb_array_elements(b->'payments') FROM bodies
            UNION ALL SELECT 'd',jsonb_array_elements(b->'closed_deals') FROM bodies)
        SELECT NOT EXISTS((TABLE original EXCEPT ALL TABLE routed) UNION ALL (TABLE routed EXCEPT ALL TABLE original)) ok`,
        [JSON.stringify(proofs)]);
    assert(parity.ok);
    result.phase='write and verify';
    const input=JSON.stringify(feeds.map(({codec,body})=>({k:codec.handle,v:codec.stamp,body})));
    await owner.query(`INSERT INTO veo_messages.customer_profiles AS old(handle,stamp,sealed)
        SELECT decode(k,'hex'),decode(v,'hex'),decode(body,'hex') FROM jsonb_to_recordset($1) f(k text,v text,body text)
        ON CONFLICT(handle) DO UPDATE SET stamp=EXCLUDED.stamp,sealed=EXCLUDED.sealed WHERE old.stamp<>EXCLUDED.stamp`,[input]);
    async function verify(){
        const restored=await owner.query(`SELECT k,public.veo_customer_projection($2,k,v) result
            FROM jsonb_to_recordset($1) f(k text,v text)`,[input,SHARD_OWNER]);
        const map=new Map(restored.rows.map(r=>[r.k,r.result]));
        assert.equal(map.size,feeds.length);
        for(const {codec,route} of feeds){
            const match=map.get(codec.handle);
            assert(match?.stamp===codec.stamp && codec.open(match.body)===route.body);
        }
    }
    await verify();
    result.phase='denial';
    await core.query('SAVEPOINT denied');
    await assert.rejects(core.query('SELECT public.veo_customer_route(gen_random_uuid(),$1,true)',
        [people[0].customer]),e=>e.code==='42501');
    await core.query('ROLLBACK TO SAVEPOINT denied');
    assert.deepEqual(before,await one(core,controls));
    Object.assign(result,{profiles:people.length,ownerProfiles:feeds.length,counts,remoteCounts:remote,controlsMatched:true});
    result.phase='commit owner';
    await owner.query(commit?'COMMIT':'ROLLBACK');
    if(commit)await verify();
    result.phase='commit Core';
    await core.query(commit?'COMMIT':'ROLLBACK');
    result.phase=commit?'verified':'rehearsed';
} catch(e) {
    result.error=e.code||e.name;
    result.position=e.position;
    result.routine=e.routine;
    process.exitCode=1;
} finally {
    await Promise.allSettled([core.end(),owner.end()]);
    console.log(JSON.stringify(result));
}
