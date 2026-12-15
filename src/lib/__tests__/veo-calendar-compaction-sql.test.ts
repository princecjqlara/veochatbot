import { beforeAll, afterAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite-pgvector';
import { schemaMigrationPlan } from '../../../scripts/lib/database-migration-safety.mjs';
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
 // Seed the legacy table immediately before compaction. Archive triggers
 // depend on the compact table, so keep all later migrations in release order.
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
 for(const migration of migrations.slice(prepare))await db.exec(migration.sql);
 await db.exec("CREATE OR REPLACE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT '{\"metrics_fresh\":true,\"resource_metrics_fresh\":true,\"resource_pressure\":false,\"optional_work_paused\":false,\"disk_available_bytes\":1500000000,\"resources\":{\"memory_available_bytes\":134217728,\"load_1m\":0.2,\"load_5m\":0.2,\"cpu_count\":2}}'::jsonb$$");
},180000);
afterAll(async()=>{await db?.close();});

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
