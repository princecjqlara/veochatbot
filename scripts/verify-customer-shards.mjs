import assert from 'node:assert/strict';
import pg from 'pg';
import {createClient} from '@supabase/supabase-js';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {secondaryClient} from './lib/veo-second-database.mjs';
import {customerFinancials,customerStore,customerCodec} from '../src/lib/veo-customer-shards.mjs';
import {SHARD_OWNER,THIRD_HISTORY_OWNER,thirdHistoryProject} from '../src/lib/veo-shard-history.mjs';
import {candidateOptions} from './lib/veo-third-database.mjs';
import {customerDestination} from '../src/lib/veo-customer-shards.mjs';

// Default is entirely read-only. --backfill refreshes only the already routed
// projections. Both modes require the real service-side keys and trusted CA.
const core=maintenanceClient(),owners=new Map([[SHARD_OWNER,secondaryClient()]]);
const backfill=process.argv[2]==='--backfill';
const db=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,
    {auth:{persistSession:false,autoRefreshToken:false}});
const out={phase:'database'};
try{
    assert(process.argv.length===2 || (backfill && process.argv.length===3));
    if(process.env.VEO_SHARD_03_READS==='true'){
        thirdHistoryProject(process.env);
        owners.set(THIRD_HISTORY_OWNER,new pg.Client(candidateOptions(process.env)));
    }
    if(backfill)assert(owners.size===2);
    for(const id of owners.keys())customerDestination(id);
    const clients=[core,...owners.values()];
    await Promise.all(clients.map(c=>c.connect()));
    await Promise.all(clients.map(c=>c.query((c===core||!backfill?'BEGIN READ ONLY':'BEGIN')+
        ";SET LOCAL jit=off;SET LOCAL timezone='UTC';SET LOCAL statement_timeout='12s';SET LOCAL lock_timeout='1s';SET LOCAL idle_in_transaction_session_timeout='45s'")));
    const buckets=(await core.query(`SELECT count(*)::int total,count(*) FILTER(WHERE owner_id IS NULL)::int local,
        count(*) FILTER(WHERE owner_id=$1)::int remote,count(*) FILTER(WHERE owner_id=$2)::int third
        FROM veo_routing.buckets`,[SHARD_OWNER,THIRD_HISTORY_OWNER])).rows[0];
    assert.equal(buckets.total,1024);
    assert.equal(buckets.remote+buckets.local+buckets.third,buckets.total);
    assert(!buckets.third||owners.has(THIRD_HISTORY_OWNER));
    if(backfill)assert(buckets.remote===512&&buckets.third===512);
    const projections=new Map();
    const changes=new Map();
    for(const [id,owner] of owners){
        const access=(await owner.query(`SELECT (SELECT id FROM veo_messages.identity)=$1
            AND EXISTS(SELECT FROM pg_trigger WHERE tgrelid='veo_messages.customer_profiles'::regclass
                AND tgfoid='veo_messages.check_growth()'::regprocedure AND tgenabled='O')
            AND NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated']) r WHERE
                has_function_privilege(r,'public.veo_customer_projection(uuid,text,text,text,text)','EXECUTE'))
            AND has_function_privilege('service_role','public.veo_customer_projection(uuid,text,text,text,text)','EXECUTE') ok`,[id])).rows[0];
        assert(access.ok);
        const served=(await owner.query(`SELECT encode(handle,'hex') handle,encode(stamp,'hex') stamp,encode(sealed,'hex') sealed
            FROM veo_messages.customer_profiles`)).rows;
        projections.set(id,new Map(served.map(r=>[r.handle,r])));
        changes.set(id,[]);
    }
    const data=(await core.query(`WITH people AS (
        SELECT contact_id FROM public.veo_orders UNION SELECT contact_id FROM public.veo_closed_deals WHERE voided_at IS NULL
    ) SELECT a.user_id actor,public.veo_customer_route(a.user_id,c.id,true) route
        FROM people JOIN public.contacts c ON c.id=people.contact_id JOIN public.pages p ON p.id=c.page_id
        JOIN LATERAL (SELECT user_id FROM public.veo_accounts WHERE active AND role='owner'
            AND tenant_id=p.veo_tenant_id AND public.veo_can_page(user_id,p.id) LIMIT 1) a ON true`)).rows;
    const people=(await core.query(`SELECT count(*)::int n FROM (
        SELECT contact_id FROM public.veo_orders UNION SELECT contact_id FROM public.veo_closed_deals WHERE voided_at IS NULL
    ) customers`)).rows[0].n;
    Object.assign(out,{buckets,profiles:data.length,expectedProfiles:people,storedProjections:[...projections.values()].map(p=>p.size)});
    assert.equal(data.length,people);
    const samples=new Map();
    let verified=0;
    for(const entry of data){
        const route=entry.route;
        samples.set(route.owner,entry);
        if(!route.owner)continue;
        const codec=customerCodec(route);
        const current=projections.get(route.owner);
        assert(current);
        const item=current.get(codec.handle);
        if(item?.stamp===codec.stamp){
            assert(codec.open(item.sealed)===route.body);
            verified++;
        }else{
            changes.get(route.owner).push({codec,route,expected:item?.stamp||null});
        }
        current.delete(codec.handle);
    }
    const unmatched=[...projections.values()].reduce((sum,p)=>sum+p.size,0);
    Object.assign(out,{verified,unmatchedProjections:unmatched,changesByOwner:[...changes.values()].map(rows=>rows.length)});
    assert.equal(unmatched,0);
    const expectedReads=[...samples.keys()].filter(Boolean).length;
    assert(expectedReads>0);
    if(backfill){
        out.phase='refresh';
        for(const [id,entries] of changes){
            const owner=owners.get(id);
            for(let start=0;start<entries.length;start+=100){
                const batch=entries.slice(start,start+100);
                const payload=batch.map(({codec,route,expected})=>({k:codec.handle,v:codec.stamp,expected,body:codec.seal(route.body)}));
                const result=await owner.query(`SELECT k,public.veo_customer_projection($2,k,v,expected,body) result
                    FROM jsonb_to_recordset($1) f(k text,v text,expected text,body text)`,[JSON.stringify(payload),id]);
                const saved=new Map(result.rows.map(r=>[r.k,r.result]));
                for(const {codec,route} of batch){
                    const item=saved.get(codec.handle);
                    assert(item?.stamp===codec.stamp && codec.open(item.body)===route.body);
                    verified++;
                }
            }
        }
        // Check the authoritative view again before committing any projections.
        const recheck=await core.query(`SELECT bool_and(veo_customer_route(actor,customer,true)=route) ok
            FROM jsonb_to_recordset($1) x(actor uuid,customer uuid,route jsonb)`,
            [JSON.stringify(data.map(({actor,route})=>({actor,customer:route.customer,route})))]);
        assert(recheck.rows[0].ok);
    }
    assert.equal(verified,data.filter(e=>e.route.owner).length);
    out.verified=verified;
    Object.assign(out,{coreBytes:(await core.query(
        'SELECT pg_database_size(current_database()) n')).rows[0].n,ownerProfileBytes:await Promise.all([...owners.values()].map(async owner=>
        (await owner.query("SELECT pg_total_relation_size('veo_messages.customer_profiles') n")).rows[0].n))});
    await core.query('ROLLBACK');
    out.phase='owner transactions';
    // Core is read-only. Independent owner commits are safe to retry after a partial outage.
    for(const owner of owners.values())await owner.query(backfill?'COMMIT':'ROLLBACK');
    out.committed=backfill;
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
    assert.equal(remoteReads,expectedReads);
    const denied=await db.rpc('veo_customer_route',{p_actor:'00000000-0000-4000-8000-000000000000',
        p_contact:data[0].route.customer,p_build:true});
    assert.equal(denied.error?.code,'42501');
    Object.assign(out,{apiChecks:samples.size,remoteReads,denial:true,phase:'verified'});
}catch(e){
    out.error=e.code||e.name;
    process.exitCode=1;
}finally{
    await Promise.allSettled([core,...owners.values()].map(client=>client.end()));
    console.log(JSON.stringify(out));
}
