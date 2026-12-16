import assert from 'node:assert/strict';
import {createClient} from '@supabase/supabase-js';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {secondaryClient} from './lib/veo-second-database.mjs';
import {customerFinancials,customerStore,customerCodec} from '../src/lib/veo-customer-shards.mjs';
import {SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';

const core=maintenanceClient(),owner=secondaryClient();
const db=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,
    {auth:{persistSession:false,autoRefreshToken:false}});
const out={phase:'database'};
try{
    await Promise.all([core.connect(),owner.connect()]);
    for(const client of [core,owner])await client.query("BEGIN READ ONLY;SET LOCAL jit=off;SET LOCAL timezone='UTC';SET LOCAL statement_timeout='12s'");
    const buckets=(await core.query(`SELECT count(*)::int total,count(*) FILTER(WHERE owner_id IS NULL)::int local,
        count(*) FILTER(WHERE owner_id=$1)::int remote FROM veo_routing.buckets`,[SHARD_OWNER])).rows[0];
    assert.equal(buckets.total,1024);
    assert.equal(buckets.remote+buckets.local,buckets.total);
    const data=(await core.query(`WITH people AS (
        SELECT contact_id FROM public.veo_orders UNION SELECT contact_id FROM public.veo_closed_deals WHERE voided_at IS NULL
    ) SELECT a.user_id actor,public.veo_customer_route(a.user_id,c.id,true) route
        FROM people JOIN public.contacts c ON c.id=people.contact_id JOIN public.pages p ON p.id=c.page_id
        JOIN LATERAL (SELECT user_id FROM public.veo_accounts WHERE active AND role='owner'
            AND tenant_id=p.veo_tenant_id AND public.veo_can_page(user_id,p.id) LIMIT 1) a ON true`)).rows;
    const served=(await owner.query(`SELECT encode(handle,'hex') handle,encode(stamp,'hex') stamp,encode(sealed,'hex') sealed
        FROM veo_messages.customer_profiles WHERE EXISTS(SELECT FROM veo_messages.identity WHERE id=$1)`,[SHARD_OWNER])).rows;
    const projections=new Map(served.map(r=>[r.handle,r]));
    const people=(await core.query(`SELECT count(*)::int n FROM (
        SELECT contact_id FROM public.veo_orders UNION SELECT contact_id FROM public.veo_closed_deals WHERE voided_at IS NULL
    ) customers`)).rows[0].n;
    Object.assign(out,{buckets,profiles:data.length,expectedProfiles:people,storedProjections:served.length});
    assert.equal(data.length,people);
    const samples=new Map();
    let verified=0;
    for(const entry of data){
        const route=entry.route;
        samples.set(route.owner,entry);
        if(!route.owner)continue;
        const codec=customerCodec(route);
        const item=projections.get(codec.handle);
        assert(item && item.stamp===codec.stamp && codec.open(item.sealed)===route.body);
        projections.delete(codec.handle);
        verified++;
    }
    assert.equal(samples.size,2);
    Object.assign(out,{verified,unmatchedProjections:projections.size});
    assert.equal(projections.size,0);
    Object.assign(out,{coreBytes:(await core.query(
        'SELECT pg_database_size(current_database()) n')).rows[0].n,secondaryBytes:(await owner.query(
        "SELECT pg_total_relation_size('veo_messages.customer_profiles') n")).rows[0].n});
    await Promise.all([core.query('ROLLBACK'),owner.query('ROLLBACK')]);
    out.phase='application';
    let remoteReads=0;
    for(const {actor,route} of samples.values()){
        const {data:access,error}=await db.rpc('veo_profile_detail_access',{p_actor:actor,p_contact:route.customer});
        assert(!error && Array.isArray(access?.branch_worker_ids));
        const workers=access.branch_worker_ids;
        const read=await customerFinancials(db,{user_id:actor,tenant_id:route.tenant},
            {id:route.customer,page_id:route.page},workers,AbortSignal.timeout(15000),async(args,signal)=>{
                assert(!args.p_body);
                const item=await customerStore(args,signal);
                if(item.stamp===args.p_stamp && item.body)remoteReads++;
                return item;
            });
        const expected=JSON.parse(route.body);
        const orders=expected.orders.filter(o=>workers.includes(o.seller_id));
        const payments=expected.payments.filter(p=>orders.some(o=>o.id===p.order_id));
        const closedDeals=expected.closed_deals.filter(d=>workers.includes(d.seller_id));
        assert.deepEqual(read,{orders,payments,closedDeals});
    }
    assert.equal(remoteReads,1);
    const denied=await db.rpc('veo_customer_route',{p_actor:'00000000-0000-4000-8000-000000000000',
        p_contact:data[0].route.customer,p_build:true});
    assert.equal(denied.error?.code,'42501');
    Object.assign(out,{apiChecks:samples.size,remoteReads,denial:true,phase:'verified'});
}catch(e){
    out.error=e.code||e.name;
    process.exitCode=1;
}finally{
    await Promise.allSettled([core.end(),owner.end()]);
    console.log(JSON.stringify(out));
}
