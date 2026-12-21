// Disposable fixtures only. Keep the clock independent of the test machine.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const migration = readFileSync(new URL('../supabase/migrations/202612190001_veo_archive_completed_echoes.sql', import.meta.url), 'utf8');
const ddl = migration.slice(migration.indexOf('CREATE FUNCTION'), migration.indexOf('REVOKE ALL'))
    .replaceAll('statement_timestamp()', "timestamptz '2026-12-21 10:00:00+00'");
const db = await PGlite.create();
try {
    await db.exec(`
        SET timezone='UTC';
        CREATE SCHEMA app_private;
        CREATE SCHEMA veo_routing;
        CREATE TABLE veo_routing.pages(page_id int,route_writes boolean);
        CREATE TABLE pages(id int,fb_page_id text,veo_enabled boolean,veo_tenant_id int);
        CREATE TABLE veo_event_inbox(event_key text,page_id int,status text,attempts int,
          conversation_key text,last_error text,lease_until timestamptz,received_at timestamptz,
          occurred_at timestamptz,payload jsonb);
        CREATE TABLE app_private.veo_calendar_messages_compact(page_id int,outbound boolean,
          manual_source boolean,occurred_at timestamptz,message_id text,client_psid text);
        CREATE FUNCTION public.veo_event_is_customer_message(jsonb) RETURNS boolean LANGUAGE sql AS
          $$ SELECT $1#>>'{entry,0,messaging,0,message,is_echo}' IS DISTINCT FROM 'true' $$;
        CREATE FUNCTION app_private.veo_calendar_pack_mid(text) RETURNS text LANGUAGE sql AS $$ SELECT $1 $$;
        CREATE FUNCTION app_private.veo_calendar_pack_psid(text) RETURNS text LANGUAGE sql AS $$ SELECT $1 $$;
        INSERT INTO pages VALUES (1,'101',true,5);
        INSERT INTO app_private.veo_calendar_messages_compact VALUES(1,true,false,'2026-12-21 02:00+00','m_test','102');
        ${ddl}`);
    const stamp='2026-12-21T02:00:00Z';
    const message={is_echo:true,mid:'m_test',app_id:123,text:'sample'};
    const payload=(msg)=>({object:'page',entry:[{id:'101',messaging:[{timestamp:Date.parse(stamp),
        sender:{id:'101'},recipient:{id:'102'},message:msg}]}]});
    const event={status:'done',attempts:0,occurred_at:stamp,received_at:stamp,
        page_id:1,event_key:'101:messaging:m_test',payload:payload(message)};
    const check=async(change,expected)=>{
        const result=await db.query('select app_private.veo_archive_age_ok(jsonb_populate_record(null::public.veo_event_inbox,$1::jsonb)) ok',
            [JSON.stringify({...event,...change})]);
        assert.equal(result.rows[0].ok,expected);
    };
    await check({},true);
    for(const change of [{status:'queued'},{attempts:1},{conversation_key:'x'},{last_error:'error'},
        {lease_until:stamp},{received_at:'2026-12-21T04:00:00Z'},{payload:null},{event_key:'different'},
        {payload:payload({...message,is_echo:false})},{payload:payload({...message,attachments:[]})},
        {payload:payload({...message,text:'lead stage set to example'})},{payload:payload('malformed')},
        {payload:payload({...message,app_id:null})}]) await check(change,false);
    await db.exec('insert into veo_routing.pages values(1,true)');
    await check({},false);
    await db.exec('delete from veo_routing.pages;update app_private.veo_calendar_messages_compact set manual_source=true');
    await check({},false);
    await check({received_at:'2026-12-11T10:00:00Z',payload:{}},true);
    console.log('Echo archive age checks passed');
} finally { await db.close(); }
