import {it,expect} from 'vitest';
import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
import {readFileSync} from 'node:fs';
import {readContactList,mergeContactSlices} from '../../src/lib/veo-contact-read.mjs';

const sql=name=>readFileSync(new URL(name+'.sql',import.meta.url),'utf8');
const id=i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
const scope={user_id:id(4),tenant_id:id(5),page_ids:[id(6)],launch_at:'2026-01-01'};
const pages=[{id:id(6),name:'Example'}];
it('issues scoped read tickets, enforces receipts, rejects replay across peers and invalidates on mutation',async()=>{
    const dbs=[];
    const start=async(term='')=>(await dbs[0].query('SELECT public.veo_contact_read_start($1,NULL,$2,25) r',
        [scope.user_id,term])).rows[0].r;
    const read=async t=>(await dbs[t.peer-1].query('SELECT public.veo_contact_read_slice($1,$2) r',[t.body,t.mac])).rows[0].r;
    try{
        for(const peer of [1,2,3]){
            const db=new PGlite({extensions:{pgcrypto}});
            dbs.push(db);
            await db.exec(`CREATE SCHEMA extensions; CREATE EXTENSION pgcrypto SCHEMA extensions;
                CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE authenticator;
                CREATE SCHEMA veo_placement; CREATE SCHEMA veo_fence; CREATE SCHEMA veo_routing;
                CREATE TABLE veo_fence.slots(active boolean,generation int);
                CREATE TABLE veo_fence.identity(peer int); INSERT INTO veo_fence.identity VALUES(${peer});
                CREATE TABLE veo_placement.planned_slots(scope text,peer int,plan_id text,slots smallint[]);
                INSERT INTO veo_placement.planned_slots VALUES('contact',${peer},'p',ARRAY[${peer}]);
                CREATE TABLE veo_placement.contact_receipt(peer int,plan_id text,digest text);
                INSERT INTO veo_placement.contact_receipt VALUES(${peer},'p',repeat('${peer}',64));
                CREATE TABLE veo_placement.contact_watch(enabled boolean,sampled timestamptz,verified timestamptz);
                INSERT INTO veo_placement.contact_watch VALUES(true,now(),now());
                CREATE TABLE public.pages(id uuid,veo_enabled boolean,veo_tenant_id uuid);
                INSERT INTO public.pages VALUES('${id(6)}',true,'${id(5)}');
                CREATE TABLE public.contacts(id uuid,page_id uuid,name text,psid text,profile_pic text,pipeline_stage text,last_interaction_at timestamptz);
                INSERT INTO public.contacts SELECT ('00000000-0000-4000-8000-00000000000'||i)::uuid,'${id(6)}','Test',i,null,'new',
                    CASE WHEN i<>3 THEN ('2026-01-01 01:00:00.00000'||i||'+00')::timestamptz END
                    FROM generate_series(1,3) i WHERE ${peer}=1 OR i=${peer};
                CREATE TABLE public.veo_contact_details(contact_id uuid,fields jsonb);
                INSERT INTO public.veo_contact_details VALUES('${id(2)}','{"region":"Island"}');
                CREATE FUNCTION veo_routing.slot(uuid,uuid,text) RETURNS int LANGUAGE sql AS $$SELECT $3::int$$;
                CREATE FUNCTION public.veo_can_page(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$SELECT $2='${id(6)}'$$;
                CREATE FUNCTION public.veo_access_context(uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT '${JSON.stringify(scope)}'::jsonb$$;
                ${sql('read-common')}
                INSERT INTO veo_placement.read_keys SELECT i,decode(repeat('0'||i,32),'hex'),repeat(i::text,64)
                    FROM generate_series(2,3) i WHERE ${peer}=1 OR i=${peer};
                ${sql(peer===1?'read-core':'read-destination')}`);
        }
        const [db]=dbs;
        expect(await start()).toBeNull();
        await db.exec('DELETE FROM veo_placement.read_dirty');
        const a=await start(),b=await start('island');
        const result=await Promise.all(a.tickets.map(read));
        const merged=mergeContactSlices([a.local,...result],scope,pages,null,0);
        expect(merged.items.map(x=>x.id)).toEqual([id(2),id(1),id(3)]);
        expect(merged.items[0].sort_time).toBeUndefined();
        expect((await read(b.tickets[0])).total).toBe(1);
        await expect(read({...a.tickets[0],peer:3})).rejects.toThrow();
        await expect(read({...a.tickets[0],body:a.tickets[0].body+' '})).rejects.toThrow();
        await expect(db.query('SELECT public.veo_contact_read_start($1,NULL,\'\',25)',[id(9)])).rejects.toThrow();
        await dbs[1].exec("UPDATE veo_placement.contact_receipt SET digest=repeat('0',64)");
        await expect(read(a.tickets[0])).rejects.toThrow();
        await db.exec("BEGIN; UPDATE public.contacts SET name='changed'");
        expect(await start()).toBeNull();
        await db.exec('ROLLBACK');
        expect((await start()).tickets.length).toBe(2);
        await db.exec('DELETE FROM public.contacts');
        expect(await start()).toBeNull();
        await dbs[1].exec('SET ROLE anon');
        await expect(read(a.tickets[0])).rejects.toThrow(/permission denied/);
    }finally{for(const db of dbs)await db.close();}
},60000);
it('discards all partial data, preserves denials and keeps large offsets on the source',async()=>{
    let fallback=0;
    const mock=out=>({rpc:name=>name==='veo_contacts_page'?(fallback++,{data:'original'}):{abortSignal:()=>out}});
    const request=(out,offset=0)=>readContactList(mock(out),scope,pages,null,'',offset,new AbortController().signal,async()=>{throw Error('miss');});
    expect((await request({data:null})).data).toBe('original');
    expect((await request({data:{actor:scope.user_id,tenant:scope.tenant_id,tickets:[{peer:2,mac:'m',body:'b'},{}]}})).data).toBe('original');
    expect((await request({error:{code:'42501'}})).error.code).toBe('42501');
    expect((await request({},101)).data).toBe('original');
    expect(fallback).toBe(3);
});
