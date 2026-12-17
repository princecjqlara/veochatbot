import { beforeAll, afterAll, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite-pgvector';
import { schemaMigrationPlan } from '../../../scripts/lib/database-migration-safety.mjs';
import { createLayouts, packKeys, packReports, verifyGroups } from '../../../scripts/lib/veo-archive-layout.mjs';
import { layouts } from '../../../scripts/lib/veo-calendar-index-trial.mjs';
import { calendarCutoverSql, calendarRollbackSql, calendarRetireSql, patchCalendarReader } from '../../../scripts/lib/calendar-compaction.mjs';

let db:PGlite;
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const owner=id(1),page=id(2),worker=id(3),contact=id(4),foreign=id(5);
const rows=async(sql:string,args:any[]=[]) => (await db.query<any>(sql,args)).rows;
const snapshot=()=>rows('SELECT row_to_json(t)::text line FROM veo_calendar_messages t ORDER BY page_id,message_id');
const isolated=async(work:()=>Promise<void>)=>{await db.exec('BEGIN');try{await work();}finally{await db.exec('ROLLBACK');}};
async function ready(){
 await db.exec('UPDATE app_private.veo_calendar_compact_control SET enabled=true');
 for(let n=0;n<40;n++){
  await db.query('SELECT app_private.veo_calendar_compact_step()');
  if((await rows('SELECT phase FROM app_private.veo_calendar_compact_control'))[0].phase==='ready')return;
 }
 throw Error('Fixture failed to reconcile');
}
async function cutover(){
 const definitions=await rows("SELECT definition FROM app_private.veo_calendar_compact_functions WHERE signature IN('veo_calendar_inputs(uuid,date,date,date,uuid)','veo_employee_profile_before_performance(uuid,uuid,date,date,uuid)') ORDER BY signature");
 expect(definitions).toHaveLength(2);
 await db.exec(calendarCutoverSql);
 for(const row of definitions)await db.exec(patchCalendarReader(row.definition));
}
beforeAll(async()=>{
 db=await PGlite.create({extensions:{'uuid-ossp':uuid_ossp,pg_trgm,vector}});
 await db.exec([
  'CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA extensions;CREATE SCHEMA cron;',
  'CREATE TABLE cron.job(jobid bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,jobname text);CREATE TABLE cron.job_run_details(end_time timestamptz);',
  "CREATE FUNCTION cron.schedule(text,text,text) RETURNS bigint LANGUAGE sql AS 'INSERT INTO cron.job(jobname) VALUES($1) RETURNING jobid';",
  "CREATE FUNCTION cron.unschedule(bigint) RETURNS boolean LANGUAGE sql AS 'DELETE FROM cron.job WHERE jobid=$1 RETURNING true';"
 ].join('\n'));
 const migrations=schemaMigrationPlan();
 // Seed the old table immediately before compaction. Later archive triggers
 // depend on the compact table and must follow its creation in release order.
 const prepare=migrations.findIndex(m=>m.name==='202612020006_veo_calendar_compact_prepare.sql');
 expect(prepare).toBeGreaterThan(0);
 for(const migration of migrations.slice(0,prepare))
  await db.exec(migration.sql.replace(/CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;/g,'-- scheduler stub'));
 await db.query("INSERT INTO users(id,email,name) VALUES($1,'owner@example.com','CJ Lara')",[owner]);
 await db.query("INSERT INTO pages(id,fb_page_id,name,access_token) VALUES($1,'111','VEO','test'),($2,'222','Foreign','test')",[page,foreign]);
 await db.query('INSERT INTO user_pages(user_id,page_id) VALUES($1,$2)',[owner,page]);
 await db.query("INSERT INTO contacts(id,page_id,psid,name,first_interaction_at) VALUES($1,$2,'2000000000000001','Client',now()-interval '2 days')",[contact,page]);
 await db.query('SELECT veo_launch($1,$2)',[owner,[page]]);
 await db.exec("UPDATE veo_tenants SET launch_at=now()-interval '40 days'");
 await db.query("SELECT veo_action($1,'create_account',$2::jsonb)",[owner,JSON.stringify({user_id:worker,parent_id:owner,role:'manager',name:'Worker',email:'worker@example.org',password_hash:'x'.repeat(40),page_ids:[page]})]);
 await db.query("INSERT INTO veo_calendar_messages SELECT $1::uuid,'m_'||rtrim(replace(translate(encode(sha512(convert_to('fixture-'||n,'UTF8')),'base64'),'+/','-_'),E'\\n',''),'='),'2000000000000001',CASE WHEN n%3=0 THEN 'out' ELSE 'in' END,'2026-11-30 10:00:00.123456+00'::timestamptz+n*interval '1 minute',CASE WHEN n%7=0 THEN 'outbound' ELSE 'facebook' END FROM generate_series(1,600)n",[page]);
 await db.exec("SET timezone='UTC';SET datestyle='ISO,YMD'");
 for(const migration of migrations.slice(prepare))
  await db.exec(migration.sql.replace(/CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;/g,'-- scheduler stub'));
 await db.exec("CREATE OR REPLACE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT '{\"metrics_fresh\":true,\"resource_metrics_fresh\":true,\"resource_pressure\":false,\"optional_work_paused\":false,\"disk_available_bytes\":1500000000,\"resources\":{\"memory_available_bytes\":134217728,\"load_1m\":0.2,\"load_5m\":0.2,\"cpu_count\":2}}'::jsonb$$");
},180000);
afterAll(async()=>{await db?.close();});

it('blocks device transfers while retaining the calendar replay guard',async()=>isolated(async()=>{
 const permissions=await rows(`SELECT role_name FROM unnest(ARRAY['anon','authenticated','service_role']) role_name
   WHERE has_function_privilege(role_name,'public.veo_head_calendar_batch(uuid,uuid,uuid,jsonb)','EXECUTE')`);
 expect(permissions).toEqual([]);
 await db.query(`INSERT INTO app_private.veo_calendar_archived_keys(page_id,message_id,archive_id)
   VALUES($1,app_private.veo_calendar_pack_mid('m_YWJj'),$2)`,[page,id(9)]);
 const insert=`INSERT INTO app_private.veo_calendar_messages_compact(page_id,message_id,client_psid,outbound,occurred_at,manual_source)
   VALUES($1,app_private.veo_calendar_pack_mid($2),app_private.veo_calendar_pack_psid('123'),false,now(),false)
   RETURNING page_id`;
 expect(await rows(insert,[page,'m_YWJj'])).toEqual([]);
 expect(await rows(insert,[page,'m_YWJk'])).toEqual([{page_id:page}]);
}));

it('prepares without copying history and reversibly encodes exact text including unusual formats',async()=>{
 expect((await rows('SELECT enabled,phase FROM app_private.veo_calendar_compact_control'))[0]).toEqual({enabled:false,phase:'copy'});
 expect((await rows('SELECT count(*)::int n FROM app_private.veo_calendar_messages_compact'))[0].n).toBe(0);
 for(const text of ['', 'm_YWJj','m_AB','m_AA','m_a','m_YWJj\n','future:😺','000123456789','18446744073709551615','18446744073709551616']){
  expect((await rows('SELECT app_private.veo_calendar_unpack_mid(app_private.veo_calendar_pack_mid($1)) mid,app_private.veo_calendar_unpack_psid(app_private.veo_calendar_pack_psid($1)) psid',[text]))[0]).toEqual({mid:text,psid:text});
 }
});
it('copies in short batches, preserves newer source corrections and reconciles every retained field',async()=>isolated(async()=>{
 const before=await snapshot();await db.exec('UPDATE app_private.veo_calendar_compact_control SET enabled=true');
 expect((await rows('SELECT app_private.veo_calendar_compact_step() r'))[0].r).toEqual({phase:'copy',rows:250});
 const key=JSON.parse(before[0].line).message_id;
 await db.query("UPDATE veo_calendar_messages SET client_psid='000123456789',occurred_at='2026-12-01T01:02:03.987654Z',source='facebook' WHERE page_id=$1 AND message_id=$2",[page,key]);
 await ready();
 expect((await rows('SELECT verified_source_rows::int source,verified_target_rows::int target FROM app_private.veo_calendar_compact_control'))[0]).toEqual({source:600,target:600});
 const corrected=await snapshot();await cutover();expect(await snapshot()).toEqual(corrected);
 expect((await rows('SELECT occurred_at::text at FROM veo_calendar_messages WHERE message_id=$1',[key]))[0].at).toContain('.987654');
}));
it('preserves duplicate precedence, plain service writes and synchronized rollback after cutover',async()=>isolated(async()=>{
 await ready();await cutover();
 const at='2026-12-01T02:00:00.123456Z';
 await db.query('SELECT app_private.veo_calendar_record($1,$2,$3,true,$4,true)',[page,'m_YWJj','2000000000000001',at]);
 await db.query('SELECT app_private.veo_calendar_record($1,$2,$3,true,$4,true)',[page,'m_YWJj','another','2026-12-02T02:00:00Z']);
 expect((await rows("SELECT client_psid,source,occurred_at::text at FROM veo_calendar_messages WHERE message_id='m_YWJj'"))[0]).toMatchObject({client_psid:'2000000000000001',source:'outbound',at:'2026-12-01 02:00:00.123456+00'});
 await db.query('SELECT veo_calendar_capture_message($1,$2,$3)',[page,'2026-12-01T02:00:01.654321Z',JSON.stringify({entry:[{id:'111',messaging:[{sender:{id:'111'},recipient:{id:'2000000000000001'},message:{mid:'m_YWJj',is_echo:true}}]}]})]);
 expect((await rows("SELECT source,occurred_at::text at FROM veo_calendar_messages WHERE message_id='m_YWJj'"))[0]).toEqual({source:'facebook',at:'2026-12-01 02:00:01.654321+00'});
 await db.query("INSERT INTO veo_calendar_messages VALUES($1,'manual:😺','000123456789','in',$2,'facebook')",[page,at]);
 await db.exec("UPDATE veo_calendar_messages SET direction='out',occurred_at=occurred_at+interval '1 microsecond' WHERE message_id='manual:😺'");
 await db.exec('SAVEPOINT duplicate');
 await expect(db.query("INSERT INTO veo_calendar_messages VALUES($1,'manual:😺','x','in',now(),'facebook')",[page])).rejects.toThrow(/duplicate/);
 await db.exec('ROLLBACK TO duplicate');
 await db.exec("DELETE FROM veo_calendar_messages WHERE message_id='manual:😺'");
 const active=await snapshot();
 expect(await rows('SELECT row_to_json(t)::text line FROM app_private.veo_calendar_messages_rollback t ORDER BY page_id,message_id')).toEqual(active);
 const saved=await rows("SELECT definition FROM app_private.veo_calendar_compact_functions WHERE signature IN('veo_calendar_inputs(uuid,date,date,date,uuid)','veo_employee_profile_before_performance(uuid,uuid,date,date,uuid)')");
 await db.exec(calendarRollbackSql);for(const row of saved)await db.exec(row.definition);
 expect(await snapshot()).toEqual(active);
 await db.query('SELECT app_private.veo_calendar_record($1,$2,$3,false,now(),false)',[page,'after-rollback','2000000000000001']);
 expect((await rows("SELECT count(*)::int n FROM app_private.veo_calendar_messages_compact WHERE message_id=app_private.veo_calendar_pack_mid('after-rollback')"))[0].n).toBe(1);
}));
it('keeps report output and permission boundaries after reader rewrite and old-table retirement',async()=>isolated(async()=>{
 const readCalendar=()=>rows('SELECT veo_calendar_inputs($1,$2,$3,$2,$4) r',[owner,'2026-11-30','2026-12-02',page]);
 const profile=()=>rows('SELECT veo_employee_profile_before_performance($1,$2,$3,$4,$5) r',[owner,worker,'2026-11-30','2026-12-02',page]);
 const beforeProfile=await profile();
 const before=await readCalendar();await ready();await cutover();const after=await readCalendar();
 for(const result of [before,after]){delete result[0].r.as_of;delete result[0].r.scope;}
 expect(after).toEqual(before);
 const afterProfile=await profile();delete beforeProfile[0].r.as_of;delete afterProfile[0].r.as_of;expect(afterProfile).toEqual(beforeProfile);
 await db.exec('SAVEPOINT service;SET ROLE service_role');
 expect((await rows('SELECT count(*)::int n FROM public.veo_calendar_messages'))[0].n).toBe(600);
 expect((await rows('SELECT message_id,client_psid FROM public.veo_calendar_messages LIMIT 1'))[0].message_id).toBeTruthy();
 await db.exec('RESET ROLE;RELEASE service');
 await db.exec('SAVEPOINT denied');
 await expect(db.query('SELECT veo_calendar_inputs($1,$2,$3,$2,$4)',[worker,'2026-11-30','2026-12-02',page])).rejects.toThrow(/access|denied/i);
 await db.exec('ROLLBACK TO denied;SAVEPOINT anon;SET ROLE anon');
 await expect(db.query('SELECT * FROM public.veo_calendar_messages')).rejects.toThrow(/permission/);
 await db.exec('ROLLBACK TO anon;RESET ROLE');
 expect((await rows("SELECT has_function_privilege('authenticated','app_private.veo_calendar_record(uuid,text,text,boolean,timestamptz,boolean)','EXECUTE') allowed"))[0].allowed).toBe(false);
 const all=await snapshot();await db.exec(calendarRetireSql);expect(await snapshot()).toEqual(all);
 await db.query('SELECT app_private.veo_calendar_record($1,$2,$3,false,now(),false)',[page,'after-retirement','2000000000000001']);
 expect((await rows("SELECT count(*)::int n FROM veo_calendar_messages WHERE message_id='after-retirement'"))[0].n).toBe(1);
}));
it('refuses a mismatched copy and leaves original history available',async()=>isolated(async()=>{
 await db.exec('UPDATE app_private.veo_calendar_compact_control SET enabled=true');
 for(let n=0;n<4;n++)await db.query('SELECT app_private.veo_calendar_compact_step()');
 expect((await rows('SELECT phase FROM app_private.veo_calendar_compact_control'))[0].phase).toBe('verify_source');
 await db.exec("UPDATE app_private.veo_calendar_messages_compact SET occurred_at=occurred_at+interval '1 second'");
 const before=await snapshot();await db.exec('SAVEPOINT mismatch');
 await expect(db.query('SELECT app_private.veo_calendar_compact_step()')).rejects.toThrow(/reconciliation differs/);
 await db.exec('ROLLBACK TO mismatch');
 expect(await snapshot()).toEqual(before);
 expect((await rows('SELECT phase FROM app_private.veo_calendar_compact_control'))[0].phase).toBe('verify_source');
}));

it('preserves full and selected exports, demographic evidence, calendar, staff and earnings after a verified archive',async()=>isolated(async()=>{
 await ready();await cutover();
 await db.exec(`CREATE SCHEMA IF NOT EXISTS storage;
 CREATE TABLE IF NOT EXISTS storage.buckets(id text PRIMARY KEY,public boolean);
 CREATE TABLE IF NOT EXISTS storage.objects(bucket_id text,name text,version text,metadata jsonb);
 INSERT INTO storage.buckets VALUES('veo-event-archives',false),('veo-event-archive-backups',false);
 UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='test';`);
 const gate=async()=> (await rows('SELECT public.veo_event_archive_readiness() r'))[0].r;
 expect(await gate()).toMatchObject({ready:true,storage_bytes:0});
 expect((await rows("SELECT has_function_privilege('authenticated','public.veo_event_archive_readiness()','EXECUTE') exposed"))[0].exposed).toBe(false);
 await db.exec("SAVEPOINT limits; UPDATE storage.buckets SET public=true");
 expect(await gate()).toMatchObject({ready:false,reason:'storage'});
 await db.exec("ROLLBACK TO limits; INSERT INTO storage.objects VALUES('other','x','v1',jsonb_build_object('size',649000000))");
 expect(await gate()).toMatchObject({ready:true,max_batches:1});
 await db.exec("UPDATE storage.objects SET metadata=jsonb_build_object('size',650000000-524288)");
 expect(await gate()).toMatchObject({ready:true,max_batches:1});
 await db.exec("UPDATE storage.objects SET metadata=jsonb_build_object('size',650000000-524288+1)");
 expect(await gate()).toMatchObject({ready:false,reason:'storage'});
 await db.exec("UPDATE storage.objects SET metadata=null");
 expect(await gate()).toMatchObject({ready:false,reason:'storage'});
 await db.exec("ROLLBACK TO limits");
 const {packCompletedEvents,sha256}=await import('../veo-event-archive-codec.mjs');
 const customer='2000000000000001';
 for (const [index,psid] of [customer,'other',customer,'other'].entries()) {
  const body={entry:[{id:'111',[index===2?'standby':'messaging']:[{sender:{id:psid},recipient:{id:'111'},
    message:{mid:index===0?'m_YWJj':'msg'+index,text:'City: Manila '+index,attachments:[{payload:{url:'private-url'}}]}}]}]};
  await db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,received_at,payload,status)
   VALUES($1,$2,now()-interval '9 days'+$3::int*interval '1 microsecond',now()-interval '8 days',$4,'done')`,
   [index===0?'111:messaging:m_YWJj':'key'+index,page,index%2,JSON.stringify(body)]);
 }
 await db.query(`INSERT INTO veo_orders(id,request_id,tenant_id,team_id,page_id,contact_id,seller_id,description,total_minor,currency,created_by,created_at)
 SELECT $1,$2,tenant_id,id,$3,$4,$5,'Order',10000,'PHP',$6,now()-interval '9 days' FROM veo_teams WHERE manager_id=$5 LIMIT 1`,
 [id(511),id(512),page,contact,worker,owner]);
 await db.query(`INSERT INTO veo_payments(request_id,order_id,kind,amount_minor,reference,occurred_at,verified_by)
 VALUES($1,$2,'full',10000,'TEST',now()-interval '8 days',$3)`,[id(513),id(511),owner]);
 // Make the profile exercise actual ownership, an attributed reply and a
 // second conversation day with a Page response only.
 await db.query(`INSERT INTO veo_client_claims(contact_id,tenant_id,page_id,user_id,claimed_at)
   SELECT $1,veo_tenant_id,id,$2,now()-interval '12 days' FROM pages WHERE id=$3`,[contact,worker,page]);
 await db.query(`INSERT INTO veo_calendar_messages VALUES
   ($1,'in-owned',$2,'in',now()-interval '10 days','facebook'),
   ($1,'in-page',$2,'in',now()-interval '8 days','facebook'),
   ($1,'page-reply',$2,'out',now()-interval '8 days'+interval '1 minute','facebook')`,[page,customer]);
 await db.query(`INSERT INTO outbound_message_events(page_id,contact_id,message_id,source_type,actor_user_id,sent_at)
   VALUES($1,$2,'worker-reply','manual',$3,now()-interval '10 days'+interval '1 minute')`,[page,contact,worker]);
 await db.query("SELECT veo_demographic_action($1,$2,'refresh')",[owner,contact]);
 const claim=(await rows('SELECT * FROM veo_demographic_claim(1)'))[0];
 const business=async()=>rows(`SELECT veo_salary($1,veo_today()-8) salary,
  veo_finance_days($2,veo_today()-10,veo_today()-7,$3,$1) finance,
  veo_employee_profile($2,$1,veo_today()-10,veo_today()-7,$3)-'as_of'-'scope' employee,
  veo_calendar_inputs($2,veo_today()-10,veo_today()-7,veo_today()-10,$3)-'scope'-'as_of' calendar,
  veo_demographic_sources($4,$5) evidence`,[worker,owner,page,contact,claim.claim_token]);
 const exportBatch=async(scope:string)=>{
  await db.query(`INSERT INTO conversation_export_jobs(id,created_by,page_id,scope,status,contact_ids,filename,storage_prefix,claim_token)
   VALUES($1,$2,$3,$4,'running',$5,'test.csv','test',$6)`,[id(30),owner,page,scope,JSON.stringify([contact]),id(31)]);
  const fetch=async()=> (await rows('SELECT veo_export_history($1,$2) r',[id(30),id(31)]))[0].r;
  const batch=await fetch();expect(await fetch()).toEqual(batch);
  await db.query('DELETE FROM conversation_export_jobs WHERE id=$1',[id(30)]);
  return batch;
 };
 const before=await business(),all=await exportBatch('all'),selected=await exportBatch('selected');
 expect(before[0].evidence.messages).toHaveLength(2);
 expect(all.events.map((e:any)=>e.event_key)).toEqual(['111:messaging:m_YWJj','key2','key1','key3']);
 expect(selected.events.map((e:any)=>e.event_key)).toEqual(['111:messaging:m_YWJj','key2']);
 expect(all.conversations).toBe(2);expect(selected.conversations).toBe(1);
 expect(JSON.stringify(all)).not.toContain('private-url');
 expect(before[0].employee.summary).toMatchObject({answered_client_days:1});
 expect(before[0].employee.summary.unattributed_reply_client_days).toBeGreaterThan(0);
 // Use the identical candidate definitions on the disposable full schema.
 const install=async(specs:string[])=>{
  await db.exec('DROP INDEX app_private.veo_calendar_compact_conversation');
  for(const [n,spec] of specs.entries())
   await db.exec('CREATE INDEX trial_conversation_'+n+' ON app_private.veo_calendar_messages_compact'+spec);
 };
 const history=await snapshot();
 for(const specs of [layouts.split,layouts.timed]){
  await db.exec('SAVEPOINT candidate');
  await install(specs);
  expect(await business()).toEqual(before);
  expect(await snapshot()).toEqual(history);
  await db.exec('ROLLBACK TO candidate; RELEASE candidate');
 }
 await install(layouts.compact);
 expect(await snapshot()).toEqual(history);
 expect(await business()).toEqual(before);
 const token=(await rows('SELECT veo_event_archive_begin(true) token'))[0].token;
 const tenant=(await rows('SELECT veo_tenant_id t FROM pages WHERE id=$1',[page]))[0].t;
 const lines=(await rows("SELECT row_to_json(i)::text line FROM veo_event_inbox i WHERE event_key IN ('111:messaging:m_YWJj','key1')")).map(r=>r.line);
 const chunk=(await packCompletedEvents(lines,new Map([[page,tenant]]))).chunks[0];
 const m=(await rows('SELECT veo_event_archive_prepare($1,$2,$3,$4,$5,$6) m',
  [token,chunk.manifest.id,page,lines,chunk.compressed.length,sha256(chunk.compressed)]))[0].m;
 await db.query(`INSERT INTO storage.objects SELECT id,$1,'v1',jsonb_build_object('size',$2::int) FROM storage.buckets`,[m.object_path,m.compressed_bytes]);
 await db.query("SELECT veo_event_archive_commit($1,$2,$3,'v1','v1')",[token,m.id,lines]);
 expect(await exportBatch('all')).toEqual(all);expect(await exportBatch('selected')).toEqual(selected);
 expect(await business()).toEqual(before);
 // In this isolated fixture run the real export and demographic readers
 // against reports rebuilt from the packed IDs, including an unrecognized ID.
 expect(await rows(`SELECT count(*)::int n FROM app_private.veo_history_reports h
   CROSS JOIN LATERAL jsonb_array_elements(h.events) v WHERE h.report_hash IS NOT NULL
   AND v ? 'slot' AND v#>'{msgs,0,m}' IS NULL`)).toEqual([{n:1}]);
 await db.exec('SAVEPOINT packed_reports');
 await db.exec("UPDATE app_private.veo_history_reports SET report_hash=NULL");
 await expect(exportBatch('all')).rejects.toThrow('Missing history proof');
 await db.exec('ROLLBACK TO packed_reports');
 await db.exec("UPDATE app_private.veo_history_reports SET report_hash=sha256('corrupt'::bytea)");
 await expect(exportBatch('all')).rejects.toThrow('integrity failure');
 await db.exec('ROLLBACK TO packed_reports');
 await db.exec('DELETE FROM app_private.veo_event_archive_keys WHERE ordinal=0');
 await expect(exportBatch('all')).rejects.toThrow('sequence incomplete');
 await db.exec('ROLLBACK TO packed_reports');
 await db.exec(`UPDATE app_private.veo_history_reports h SET events=app_private.veo_history_expand(
    h.archive_number,h.events,h.report_hash),report_hash=NULL`);
 expect(await exportBatch('all')).toEqual(all);
 expect(await business()).toEqual(before);
 await db.exec('CREATE TEMP TABLE replay AS TABLE app_private.veo_event_archive_keys; CREATE TEMP TABLE reports AS TABLE app_private.veo_history_reports');
 for(const sql of createLayouts)await db.exec(sql);
 const bounds=[1,2147483647];
 for(const sql of [packKeys,packReports])await db.query(sql,bounds);
 expect(await rows(verifyGroups,bounds)).toEqual([{groups:1,keys:2,reused:1,events:2,reports_match:true,mismatches:0}]);
 // Rebuild from the original, individually indexed keys so this path
 // remains independent of the optional grouped replay lookup.
 await db.exec(`DROP TABLE pg_temp.grouped_keys;
   UPDATE app_private.veo_history_reports h
   SET events=pg_temp.decode_projection(s.events,g.ids),senders=s.senders
   FROM pg_temp.small_reports s CROSS JOIN LATERAL (
     SELECT array_agg(k.event_key ORDER BY k.ordinal) ids
     FROM app_private.veo_event_archive_keys k WHERE k.archive_number=s.archive_number
   ) g
   WHERE h.archive_number=s.archive_number`);
 expect(await exportBatch('all')).toEqual(all);
 expect(await exportBatch('selected')).toEqual(selected);
 expect(await business()).toEqual(before);
 // Use the isolated shared-identity writer on the same archived fixture.
 await db.exec(readFileSync('scripts/sql/veo-shared-identity-trial.sql','utf8'));
 await db.query("INSERT INTO trial.pages VALUES($1,'111')",[page]);
 await db.query(`INSERT INTO trial.inbox
    SELECT line::jsonb->>'event_key',$1,(line::jsonb->>'occurred_at')::timestamptz,line
    FROM unnest($2::text[]) line`,[page,lines]);
 await db.exec(`INSERT INTO trial.calendar(page_id,at_time,mid,manual)
    SELECT page_id,at_time,app_private.veo_calendar_pack_mid('m_YWJj'),false
    FROM trial.inbox WHERE k='111:messaging:m_YWJj'`);
 await db.query('SELECT trial.finish($1,$2,$3,$4)',[m.archive_number,page,lines,chunk.manifest.sha256]);
 expect(await rows('SELECT count(*)::int n FROM trial.calendar WHERE num IS NOT NULL')).toEqual([{n:1}]);
 expect(await rows('SELECT count(*)::int n FROM trial.extras')).toEqual([{n:1}]);
 expect(await rows(`SELECT count(*)::int n FROM trial.replay r JOIN app_private.veo_event_archive_keys k
   ON (r.num,r.ord,r.event_key)=(k.archive_number,k.ordinal,k.event_key)`)).toEqual([{n:2}]);
 await db.exec(`UPDATE app_private.veo_history_reports h
   SET events=pg_temp.decode_projection(s.events,g.ids),senders=s.senders
   FROM pg_temp.small_reports s CROSS JOIN LATERAL (
     SELECT array_agg(k.event_key ORDER BY k.ord) ids FROM trial.replay k WHERE k.num=s.archive_number
   ) g WHERE h.archive_number=s.archive_number`);
 expect(await exportBatch('all')).toEqual(all);
 expect(await exportBatch('selected')).toEqual(selected);
 expect(await business()).toEqual(before);
 expect(await snapshot()).toEqual(history);
 await db.exec('ROLLBACK TO packed_reports; RELEASE packed_reports');
 await db.exec("DELETE FROM app_private.veo_history_reports; SAVEPOINT missing");
 expect(await gate()).toMatchObject({ready:false,reason:'reporting'});
 await expect(exportBatch('all')).rejects.toThrow('backfill required');await db.exec('ROLLBACK TO missing');
 expect((await business())[0].evidence).toBeNull();
 await db.exec('SAVEPOINT bad');
 await expect(rows('SELECT app_private.veo_project_history($1,$2)',[m.archive_number,[...lines].reverse()])).rejects.toThrow('verification failed');
 await db.exec('ROLLBACK TO bad');
 for(let i=0;i<2;i++)await db.query('SELECT app_private.veo_project_history($1,$2)',[m.archive_number,lines]);
 expect(await gate()).toMatchObject({ready:true,recent_pair_bytes:m.compressed_bytes*2});
 await db.exec(`SAVEPOINT rate_limit;
   INSERT INTO app_private.veo_event_archives(id,tenant_id,page_id,object_path,state,row_count,raw_bytes,compressed_bytes,
    raw_sha256,compressed_sha256,first_at,last_at)
   SELECT gen_random_uuid(),tenant_id,page_id,object_path||n,'aborted',1,262144,262144,raw_sha256,compressed_sha256,first_at,last_at
   FROM app_private.veo_event_archives CROSS JOIN generate_series(1,8) n WHERE state='committed'`);
 expect(await gate()).toMatchObject({ready:true,max_batches:3});
 await db.exec(`INSERT INTO app_private.veo_event_archives(id,tenant_id,page_id,object_path,state,row_count,raw_bytes,compressed_bytes,
    raw_sha256,compressed_sha256,first_at,last_at)
   SELECT gen_random_uuid(),tenant_id,page_id,object_path||n,'aborted',1,262144,262144,raw_sha256,compressed_sha256,first_at,last_at
   FROM app_private.veo_event_archives CROSS JOIN generate_series(9,11) n WHERE state='committed'`);
 expect(await gate()).toMatchObject({ready:false,reason:'daily_limit'});
 await db.exec("UPDATE app_private.veo_event_archives SET created_at=now()-interval '25 hours' WHERE state='aborted'");
 expect(await gate()).toMatchObject({ready:true});
 await db.exec('ROLLBACK TO rate_limit');
 expect(await exportBatch('all')).toEqual(all);expect(await business()).toEqual(before);
 expect((await rows(`SELECT has_function_privilege('authenticated','public.veo_export_history(uuid,uuid)','EXECUTE') allowed,
  has_table_privilege('service_role','app_private.veo_history_reports','SELECT') raw`))[0]).toEqual({allowed:false,raw:false});
}),30000);

it('resumes at an exact event key, excludes late arrivals and rejects a revoked job',async()=>isolated(async()=>{
 await db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,payload,status)
 SELECT 'e'||(1000+n),$1,now(), '{"entry":[{"messaging":[{"sender":{"id":"111"},"recipient":{"id":"person"},"message":{"text":"ok"}}]}]}'::jsonb,
 'done' FROM generate_series(1,251) n`,[page]);
 await db.query(`INSERT INTO conversation_export_jobs(id,created_by,page_id,scope,status,filename,storage_prefix,claim_token)
 VALUES($1,$2,$3,'all','running','test.csv','test',$4)`,[id(40),worker,page,id(41)]);
 const fetch=async(token=id(41))=>(await rows('SELECT veo_export_history($1,$2) r',[id(40),token]))[0].r;
 const first=await fetch();expect(first.events).toHaveLength(250);
 await db.query('UPDATE conversation_export_jobs SET next_cursor=$1',[first.cursor]);
 await db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,payload,received_at)
 SELECT 'e1250z',page_id,occurred_at,payload,now()+interval '1 second' FROM veo_event_inbox LIMIT 1`);
 const last=await fetch();expect(last).toMatchObject({processed:1,conversations:1,cursor:null,events:[{event_key:'e1251'}]});
 await db.exec('SAVEPOINT expired');
 await expect(fetch(id(42))).rejects.toThrow();await db.exec('ROLLBACK TO expired');
 await db.query('UPDATE veo_accounts SET active=false WHERE user_id=$1',[worker]);
 await expect(fetch()).rejects.toThrow();
}),30000);

it('keeps timed client lookup and restricts date lookup to inbound rows',async()=>isolated(async()=>{
 const indexes=await rows("SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='app_private' AND tablename='veo_calendar_messages_compact'");
 expect(indexes.find(row=>row.indexname==='veo_calendar_compact_date').indexdef).toContain('WHERE (NOT outbound)');
 expect(indexes.find(row=>row.indexname==='veo_calendar_compact_conversation').indexdef).toMatch(/btree \(client_psid, outbound, occurred_at\)$/);
 await ready();
 const counts=await rows('SELECT count(*)::int n,count(*) FILTER(WHERE NOT outbound)::int inbound FROM app_private.veo_calendar_messages_compact');
 expect(counts).toEqual([{n:600,inbound:400}]);
 const patch=schemaMigrationPlan().find(m=>m.name.startsWith('202612150006_'))!;
 await expect(db.exec(patch.sql)).rejects.toThrow('Unexpected calendar index definition');
}));

it('finishes only plain API echoes with a matching calendar row and no other work',async()=>isolated(async()=>{
 await ready();await cutover();
 const time=Date.now()-60000,psid='2000000000000001';
 const fixture=(mid:string)=>({p_fb_page:'111',p_at:new Date(time).toISOString(),p_key:'111:messaging:'+mid,
  p_payload:{object:'page',entry:[{id:'111',time,messaging:[{sender:{id:'111'},recipient:{id:psid},timestamp:time,
    message:{mid,text:'News',app_id:123,is_echo:true}}]}]}});
 const ingest=async(item:ReturnType<typeof fixture>)=>{
  await db.query('SELECT public.veo_ingest_events($1)',[JSON.stringify([item])]);
  return (await rows('SELECT status,attempts,payload,conversation_key FROM veo_event_inbox WHERE event_key=$1',[item.p_key]))[0];
 };
 const first=fixture('m_YWJj');
 expect(await ingest(first)).toEqual({status:'done',attempts:0,payload:first.p_payload,conversation_key:null});
 const retry=fixture('m_YWJj');retry.p_payload.entry[0].messaging[0].message.text='Changed';
 expect((await ingest(retry)).payload).toEqual(first.p_payload);
 expect(await rows("SELECT count(*)::int n FROM veo_calendar_messages WHERE message_id='m_YWJj'")).toEqual([{n:1}]);
 const wake=async()=> (await rows("SELECT veo_claim_background_job('event-drain',$1) acquired",[worker]))[0].acquired;
 expect(await wake()).toBe(false);
 for(const change of [
  {text:'Lead stage set to Qualified'}, {text:'You took over this chat from your AI agent.'},
  {text:'You requested PHP100'}, {app_id:null}, {app_id:0}, {is_echo:false}, {attachments:[]},
  {quick_reply:{}}, {referral:{}}, {is_deleted:true}, {reply_to:{}}, {text:null}
 ]){
  await db.exec('SAVEPOINT reject');
  const item=fixture('m_YWJk');
  Object.assign(item.p_payload.entry[0].messaging[0].message,change);
  expect((await ingest(item)).status).toBe('queued');
  expect((await ingest(fixture('m_YWJl'))).status).toBe('queued');
  await db.exec('ROLLBACK TO reject; RELEASE reject');
 }
 for(const setup of [
  "INSERT INTO workflow_automations(page_id,name,message_text,page_stop_code) VALUES($1,'Flow','Start','News')",
  "INSERT INTO contact_conversion_cache(page_id,contact_id,first_inquiry_at,source_cutoff_at,source_kind) SELECT $1,id,now(),now(),'live_graph' FROM contacts WHERE page_id=$1",
  "SELECT app_private.veo_calendar_record($1,'m_YWJk','999',true,now(),false)"
 ]){
  await db.exec('SAVEPOINT guard');
  await db.query(setup,[page]);
  expect(await ingest(fixture('m_YWJk'))).toMatchObject({status:'queued',conversation_key:page+':'+psid});
  await db.exec('ROLLBACK TO guard; RELEASE guard');
 }
 const customer=fixture('m_YWJm');
 Object.assign(customer.p_payload.entry[0].messaging[0],{sender:{id:psid},recipient:{id:'111'},message:{mid:'m_YWJm',text:'Help'}});
 expect((await ingest(customer)).status).toBe('queued');
 expect((await ingest(fixture('m_YWJn'))).status).toBe('queued');
 expect(await wake()).toBe(true);
 expect(await wake()).toBe(false);
 await db.query("SELECT veo_release_background_job('event-drain',$1)",[worker]);
 await db.query("UPDATE veo_event_inbox SET next_attempt_at=now()+interval '10 minutes' WHERE event_key=$1",[customer.p_key]);
 expect(await wake()).toBe(false);
 await db.query("UPDATE veo_event_inbox SET status='processing',next_attempt_at=now(),lease_until=now()-interval '1 second' WHERE event_key=$1",[customer.p_key]);
 expect(await wake()).toBe(true);
 expect(await rows(`SELECT role_name FROM unnest(ARRAY['anon','authenticated','service_role']) role_name
  WHERE has_function_privilege(role_name,'app_private.veo_echo_needs_no_worker(uuid,text,text,timestamptz,jsonb)','EXECUTE')`)).toEqual([]);
}));

it('reconciles only exact Page app echoes before the first pending blocker in a conversation',async()=>isolated(async()=>{
 await ready();await cutover();
 const at=Date.now()-10*86400000,psid='2000000000000001';
 const timestamp=new Date(at).toISOString();
 for(const mid of ['m_YWJj','m_YWJk','m_YWJl']){
  const event={sender:{id:'111'},recipient:{id:psid},timestamp:at,message:{mid,app_id:5678,is_echo:true,text:'hello'}};
  await db.query("INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,received_at,payload,status,next_attempt_at) VALUES($1,$2,$3,$3,$4,'queued',$3)",
   ['111:messaging:'+mid,page,timestamp,JSON.stringify({object:'page',entry:[{id:'111',messaging:[event]}]})]);
  await db.query('SELECT app_private.veo_calendar_record($1,$2,$3,true,$4,false)',[page,mid,psid,timestamp]);
 }
 const review=async()=> (await rows('SELECT can_finish FROM app_private.veo_echo_review(NULL,20)')).map(r=>r.can_finish);
 expect(await review()).toEqual([true,true,true]);
 await db.exec("UPDATE veo_event_inbox SET last_error='hold' WHERE event_key LIKE '%YWJk'");
 expect(await review()).toEqual([true,false,false]);
 for(const change of [
  "attempts=1", "received_at=now()-interval '7 days'", "lease_until=now()+interval '1 hour'",
  "payload=jsonb_set(payload,'{entry,0,messaging,0,message,text}',to_jsonb('Lead stage set to Qualified'::text))",
  "payload=payload#-'{entry,0,messaging,0,message,app_id}'",
  "payload=jsonb_set(payload,'{entry,0,messaging,0,message,is_echo}','false')",
  "payload=jsonb_set(payload,'{entry,0,changes}','[]')",
  "payload=jsonb_set(payload,'{entry,0,messaging,0,timestamp}','123')"
 ]){
  await db.exec('SAVEPOINT mismatch');
  await db.exec("UPDATE veo_event_inbox SET "+change+" WHERE event_key LIKE '%YWJj'");
  expect(await review()).toEqual([false,false,false]);
  await db.exec('ROLLBACK TO mismatch; RELEASE mismatch');
 }
 await db.exec("UPDATE app_private.veo_calendar_messages_compact SET manual_source=true WHERE message_id=app_private.veo_calendar_pack_mid('m_YWJj')");
 expect(await review()).toEqual([false,false,false]);
 expect((await rows("SELECT has_function_privilege('authenticated','app_private.veo_echo_review(text,integer)','EXECUTE') allowed"))[0].allowed).toBe(false);
}));
