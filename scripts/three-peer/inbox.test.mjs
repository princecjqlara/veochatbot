import { PGlite } from '@electric-sql/pglite';
import { afterAll,beforeAll,expect,it } from 'vitest';
import { readFileSync } from 'node:fs';
import { eventQueue } from '../../src/lib/veo-peer-events';
import { createPeerMap } from '../../src/lib/veo-peer-map.mjs';

const sql=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const migration=name=>sql('../../supabase/migrations/'+name+'.sql');
const base=migration('202612150018_veo_conversation_directory').match(/CREATE FUNCTION veo_routing\.peer\([\s\S]*?\$\$;/)[0]
    +migration('202612150020_veo_virtual_customers').match(/CREATE FUNCTION veo_routing\.slot\([\s\S]*?\$\$;/)[0];
const ingest=migration('202612030001_veo_webhook_ingest_batches');
const claim=migration('202612080001_veo_bounded_event_claim_priority').match(/CREATE OR REPLACE FUNCTION public\.veo_claim_events\([\s\S]*?\$function\$;/)[0];
const pages=[{fb:'1000',page:'00000000-0000-4000-8000-000000000002',tenant:'00000000-0000-4000-8000-000000000001'}];
const {page,tenant,fb}=pages[0];
const actor='00000000-0000-4000-8000-000000000003';
const owners=Array.from({length:1024},(_,i)=>1+i%3);
const {route}=createPeerMap({owners,epochs:owners.map(()=>1)});
const dbs=[];
const signal=new AbortController().signal;
async function call(peer,op,args){
    const {rows}=await dbs[peer-1].query('SELECT public.veo_peer_inbox($1,$2,$3::jsonb) result',[peer,op,JSON.stringify(args)]);
    return rows[0].result;
}
function message(psid,mid,echo=false){
    return {p_key:fb+':messaging:'+mid,p_fb_page:fb,p_at:'2026-12-27T22:00:00Z',p_payload:{object:'page',
        entry:[{id:fb,messaging:[{sender:{id:echo?fb:psid},recipient:{id:echo?psid:fb},message:{mid}}]}]}};
}
const people=[];
for(let i=12;people.filter(Boolean).length<3;i++)people[route({page,tenant,psid:String(i)}).owner-1]=String(i);

beforeAll(async()=>{
    for(const peer of [1,2,3]){
        const db=new PGlite();
        dbs.push(db);
        await db.exec(`
            CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
            CREATE SCHEMA app_private; CREATE SCHEMA veo_routing;
            CREATE TABLE public.pages(id uuid PRIMARY KEY,fb_page_id text,veo_tenant_id uuid,veo_enabled boolean);
            INSERT INTO public.pages VALUES ('${page}','${fb}','${tenant}',true);
            CREATE TABLE public.veo_tenants(id uuid,launch_at timestamptz);
            INSERT INTO public.veo_tenants VALUES ('${tenant}','2026-01-01');
            CREATE TABLE public.veo_event_inbox(event_key text PRIMARY KEY,page_id uuid,occurred_at timestamptz,payload jsonb,
                conversation_key text,status text DEFAULT 'queued',attempts int DEFAULT 0,next_attempt_at timestamptz DEFAULT now(),
                lease_until timestamptz,last_error text,received_at timestamptz DEFAULT now());
            CREATE TABLE app_private.veo_event_archive_keys(event_key text,archive_number int);
            CREATE TABLE app_private.veo_event_archives(archive_number int,page_id uuid,state text);
            CREATE FUNCTION app_private.veo_archive_key(text) RETURNS text LANGUAGE sql AS $$ SELECT $1 $$;
            CREATE FUNCTION public.veo_event_is_customer_message(jsonb) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
            CREATE FUNCTION public.veo_capture_inbound_contact(uuid,timestamptz,jsonb) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
            CREATE FUNCTION public.veo_scope(uuid) RETURNS jsonb LANGUAGE sql AS $$
                SELECT CASE WHEN $1='${actor}' THEN jsonb_build_object('role','owner','tenant_id','${tenant}','page_ids',jsonb_build_array('${page}'),'launch_at','2026-01-01') END $$;
            CREATE TABLE app_private.veo_calendar_messages_compact(page_id uuid,client_psid bytea,outbound boolean,occurred_at timestamptz);
            CREATE FUNCTION app_private.veo_calendar_unpack_psid(bytea) RETURNS text LANGUAGE sql AS $$ SELECT convert_from($1,'UTF8') $$;
            ${base}`);
        for(const statement of [ingest,claim,sql('fence.sql'),sql('inbox.sql'),sql('report.sql')])await db.exec(statement);
        await db.exec(`INSERT INTO veo_fence.identity(peer) VALUES(${peer});
            INSERT INTO veo_fence.slots SELECT i,${peer},1,true FROM generate_series(0,1023) i WHERE i%3+1=${peer}`);
    }
},60000);
afterAll(async()=>{for(const db of dbs)await db.close()});

it('refuses stale Studio transitions and cannot claim a sending script twice',async()=>{
    const db=dbs[1],psid=people[1],slot=route({tenant,page,psid}).slot;
    await db.exec(`CREATE TABLE public.contacts(id uuid,page_id uuid,psid text);
        INSERT INTO public.contacts VALUES ('${actor}','${page}','${psid}');
        CREATE TABLE public.chatbot_contact_states(page_id uuid,contact_id uuid,status text,
          automation_epoch bigint,studio_review jsonb,updated_at timestamptz,last_bot_reply_at timestamptz);
        INSERT INTO public.chatbot_contact_states VALUES ('${page}','${actor}','active',1,
          '{"request":"script-1","epoch":1,"phase":"queued"}','2026-01-01',NULL);`);
    await db.exec(sql('studio.sql'));
    const change=generation=>db.query(`SELECT public.veo_peer_studio_change(2,$1,$2,$3,$4,$5,1,'script-1',
        'queued','2026-01-01','{"request":"script-1","epoch":1,"phase":"sending"}')::text AS stamp`,
        [generation,slot,page,actor,psid]);
    await expect(change(2)).rejects.toThrow(/Stale/);
    expect((await change(1)).rows[0].stamp).toBeTruthy();
    expect((await change(1)).rows[0].stamp).toBeNull();
});

it('accepts redelivery across three real PostgreSQL queues with no duplicate copy or alternate sender',async()=>{
    const q=eventQueue(pages,route,call);
    const events=people.map((p,i)=>message(p,'mid'+i,i===1));
    await q.persist(events,signal);
    await q.persist(events,signal);
    await expect(q.persist([message(people[1],'mid0')],signal)).rejects.toThrow();
    for(const db of dbs)expect((await db.query('SELECT * FROM public.veo_event_inbox')).rows).toHaveLength(1);
    const seen=[];
    expect(await q.drain(async ({subject})=>{seen.push(subject.owner);return new Response('ok');},10000,10)).toBe(3);
    expect(seen.sort()).toEqual([1,2,3]);
    for(const db of dbs)expect((await db.query("SELECT * FROM public.veo_event_inbox WHERE status='done'")).rows).toHaveLength(1);
});
it('rejects missing owners, invalid identities and a stale generation',async()=>{
    const invalid=message(people[0],'invalid');
    invalid.p_payload.entry[0].id='wrong';
    await expect(eventQueue(pages,route,call).persist([invalid],signal)).rejects.toThrow();
    const stale=eventQueue(pages,id=>({...route(id),generation:2}),call);
    await expect(stale.persist([message(people[0],'retry')],signal)).rejects.toThrow();
    await expect(call(1,'finish',{key:'unknown',attempt:1})).rejects.toThrow();
});
it('recovers a partial multi-peer delivery and preserves provider credit backoff',async()=>{
    const events=people.map((p,i)=>message(p,'partial'+i));
    const broken=eventQueue(pages,route,(peer,op,args)=>{
        if(peer===2&&op==='persist')throw new Error('offline');
        return call(peer,op,args);
    });
    await expect(broken.persist(events,signal)).rejects.toThrow();
    const healthy=eventQueue(pages,route,call);
    await healthy.persist(events,signal);
    expect(await healthy.drain(async()=>new Response('',{status:503,headers:{'x-veo-failure-stage':'reply_credits'}}),10000,3)).toBe(3);
    for(const db of dbs)expect((await db.query(`SELECT FROM public.veo_event_inbox WHERE status='queued'
        AND next_attempt_at>=now()+interval '9 minutes'`)).rows).toHaveLength(1);
});
it('reads authorized Manila-day facts only and rejects a revoked actor and a misplaced conversation',async()=>{
    const db=dbs[0];
    const report=(who)=>db.query('SELECT public.veo_peer_report(1,$1,$2,$3,$4,$5) r',
        [who,tenant,[page],'2026-12-27T16:00:00Z','2026-12-28T16:00:00Z']);
    await db.exec(`INSERT INTO app_private.veo_calendar_messages_compact VALUES
        ('${page}',convert_to('${people[0]}','UTF8'),false,'2026-12-27T16:00:00Z'),
        ('${page}',convert_to('${people[0]}','UTF8'),true,'2026-12-28T16:00:00Z')`);
    const {r}= (await report(actor)).rows[0];
    expect(r.slots).toHaveLength(342);
    expect(r.rows).toMatchObject([{page,psid:people[0],inbound:1,outbound:0}]);
    await expect(report(tenant)).rejects.toThrow(/access denied/);
    await db.exec(`INSERT INTO app_private.veo_calendar_messages_compact VALUES
        ('${page}',convert_to('${people[1]}','UTF8'),false,'2026-12-27T16:00:00Z')`);
    await expect(report(actor)).rejects.toThrow(/Nonlocal/);
});
