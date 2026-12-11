import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { from as copyFrom } from 'pg-copy-streams';
import pg from 'pg';
import { calendarPrepareFiles, calendarCutoverSql, calendarRollbackSql, calendarRetireSql } from './lib/calendar-compaction.mjs';
import { backupCalendar, verifyCalendarBackup } from './lib/calendar-compaction-backup.mjs';
import { digest } from './lib/database-migration-safety.mjs';
const root=path.resolve('.vercel/physical-reclaim-20261202'),binary=path.join(root,'tools/pgsql/bin'),data=path.join(root,'tools/local-data');
const directory='.vercel/calendar-compaction',report={at:new Date().toISOString(),production_connections:0,checks:[]};
const testDatabase='veo_calendar_test_'+Date.now();
const config={host:'127.0.0.1',port:55439,user:'postgres',database:testDatabase,connectionTimeoutMillis:4000,query_timeout:10000};
const admin=new pg.Client({...config,database:'postgres'}),db=new pg.Client(config),writer=new pg.Client(config);let started=false,databaseCreated=false;
const command=args=>new Promise((resolve,reject)=>{const c=spawn(path.join(binary,'pg_ctl.exe'),args,{windowsHide:true,env:{...process.env,PATH:binary+';'+process.env.PATH},stdio:['ignore','pipe','pipe']});let output='';c.stdout.on('data',b=>output+=b);c.stderr.on('data',b=>output+=b);c.on('error',reject);c.on('exit',code=>resolve({code,output}));});
const migrationSql=()=>calendarPrepareFiles.map(file=>fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n').replace(/^\s*(BEGIN|COMMIT);\s*$/gm,'')).join('\n');
const page='00000000-0000-4000-8000-000000000001';
try{
 fs.mkdirSync(directory,{recursive:true});
 assert.equal((await command(['status','-D',data])).code,3,'Local test cluster in use');
 const launch=await command(['start','-D',data,'-l',path.join(root,'local-server.log'),'-o','-h 127.0.0.1 -p 55439 -c shared_buffers=16MB -c max_connections=15 -c max_wal_senders=0 -c wal_level=minimal','-w','-t','20']);
 assert.equal(launch.code,0,launch.output);started=true;await admin.connect();await admin.query('CREATE DATABASE '+testDatabase);databaseCreated=true;await db.connect();await writer.connect();
 report.version=(await db.query('SHOW server_version')).rows[0].server_version;assert(report.version.startsWith('17.'));
 await db.query('BEGIN');
 await db.query("DO $$BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon;END IF;IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated;END IF;IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role;END IF;END$$;CREATE SCHEMA app_private;CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);CREATE TABLE pages(id uuid PRIMARY KEY,veo_enabled boolean);CREATE TABLE contacts(id uuid PRIMARY KEY,page_id uuid,psid text);CREATE TABLE outbound_message_events(page_id uuid,contact_id uuid,message_id text,sent_at timestamptz);SET timezone='UTC';SET datestyle='ISO,YMD';");
 await db.query('INSERT INTO pages VALUES($1,true)',[page]);
 await db.query('CREATE TABLE veo_calendar_messages(page_id uuid NOT NULL REFERENCES pages(id),message_id text NOT NULL,client_psid text NOT NULL,direction text NOT NULL,occurred_at timestamptz NOT NULL,source text NOT NULL,PRIMARY KEY(page_id,message_id));CREATE INDEX ON veo_calendar_messages(page_id,occurred_at);CREATE INDEX ON veo_calendar_messages(page_id,client_psid,direction,occurred_at);ALTER TABLE veo_calendar_messages ENABLE ROW LEVEL SECURITY');
 const baseline=fs.readFileSync('supabase/migrations/202611050026_veo_calendar_message_metadata.sql','utf8').replace(/\r\n/g,'\n');
 for(const name of ['veo_calendar_capture_message','veo_calendar_outbound_inserted']){
  const match=baseline.match(new RegExp('CREATE FUNCTION '+name+'[\\s\\S]*?END \\$\\$;'));assert(match);await db.query(match[0]);
 }
 await db.query("CREATE FUNCTION veo_calendar_inputs(uuid,date,date,date,uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT '{}'::jsonb$$;CREATE FUNCTION veo_employee_profile_before_performance(uuid,uuid,date,date,uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT '{}'::jsonb$$;");
 await db.query("CREATE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT '{\"metrics_fresh\":true,\"resource_metrics_fresh\":true,\"resource_pressure\":false,\"disk_available_bytes\":1500000000,\"resources\":{\"memory_available_bytes\":134217728,\"load_1m\":0.1,\"load_5m\":0.1,\"cpu_count\":2}}'::jsonb$$;CREATE FUNCTION app_private.veo_archive_capacity() RETURNS void LANGUAGE sql AS $$SELECT$$;");
 await db.query("INSERT INTO veo_calendar_messages SELECT $1,'m_'||rtrim(replace(translate(encode(sha512(convert_to('record-'||n,'UTF8')),'base64'),'+/','-_'),E'\\n',''),'='),'2000000000000001',CASE WHEN n%3=0 THEN 'out' ELSE 'in' END,'2026-11-30T01:02:03.123456Z'::timestamptz+n*interval '1 minute',CASE WHEN n%7=0 THEN 'outbound' ELSE 'facebook' END FROM generate_series(1,5000)n",[page]);
 await db.query(migrationSql());await db.query('UPDATE app_private.veo_calendar_compact_control SET enabled=true');await db.query('COMMIT');
 const first=(await db.query('SELECT message_id FROM veo_calendar_messages ORDER BY page_id,message_id LIMIT 1')).rows[0].message_id;
 await writer.query('BEGIN');await writer.query('SELECT 1 FROM veo_calendar_messages WHERE page_id=$1 AND message_id=$2 FOR UPDATE',[page,first]);
 await assert.rejects(db.query('SELECT app_private.veo_calendar_compact_step()'),e=>e.code==='55P03');
 assert.equal((await db.query('SELECT count(*)::int n FROM app_private.veo_calendar_messages_compact')).rows[0].n,0);
 await writer.query("UPDATE veo_calendar_messages SET occurred_at='2026-12-01T01:02:03.654321Z' WHERE page_id=$1 AND message_id=$2",[page,first]);await writer.query('COMMIT');
 for(let i=0;i<60;i++){
  await db.query('SELECT app_private.veo_calendar_compact_step()');
  if((await db.query('SELECT phase FROM app_private.veo_calendar_compact_control')).rows[0].phase==='ready')break;
 }
 assert.equal((await db.query('SELECT phase FROM app_private.veo_calendar_compact_control')).rows[0].phase,'ready');
 report.checks.push('busy source row rejects batch without partial writes','newer committed source correction preserved','all 5000 rows reconciled in both directions');
 const backupFile=directory+'/native-fixture-'+report.at.replace(/\D/g,'')+'.jsonl.gz';
 const backup=await backupCalendar(db,'public.veo_calendar_messages',backupFile,async()=>{});assert.equal(backup.rows,5000);
 await db.query('CREATE TEMP TABLE restore_raw(line text);CREATE TEMP TABLE restore_calendar(LIKE veo_calendar_messages INCLUDING ALL)');
 await pipeline(fs.createReadStream(backupFile),createGunzip(),db.query(copyFrom("COPY restore_raw(line) FROM STDIN WITH(FORMAT csv,DELIMITER E'\\t',QUOTE E'\\x01')")));
 await db.query('INSERT INTO restore_calendar SELECT (json_populate_record(NULL::restore_calendar,line::json)).* FROM restore_raw');
 const hash=async table=>(await db.query("SELECT count(*)::int n,md5(string_agg(row_to_json(t)::text,E'\\n' ORDER BY page_id,message_id)) hash FROM "+table+' t')).rows[0];
 assert.deepEqual(await hash('restore_calendar'),await hash('veo_calendar_messages'));
 report.checks.push('complete gzip backup restored into PostgreSQL 17 with identical records');
 report.backup_restore=await verifyCalendarBackup(backupFile);
 await db.query('BEGIN');await db.query("SELECT pg_advisory_xact_lock(hashtextextended('veo-calendar-format-cutover',0))");
 let settled=false;const pending=writer.query('SELECT app_private.veo_calendar_record($1,$2,$3,false,$4,false)',[page,'cutover-race','000123456789','2026-12-01T11:12:13.999999Z']).then(()=>{settled=true;});
 await new Promise(resolve=>setTimeout(resolve,50));assert(!settled,'Writer did not wait for cutover gate');
 await db.query(calendarCutoverSql);await db.query('COMMIT');await pending;
 assert.equal((await db.query("SELECT occurred_at::text at FROM veo_calendar_messages WHERE message_id='cutover-race'")).rows[0].at,'2026-12-01 11:12:13.999999+00');
 assert.deepEqual(await hash('veo_calendar_messages'),await hash('app_private.veo_calendar_messages_rollback'));
 report.checks.push('writer waiting at cutover chooses new storage after the gate','new activity mirrored into rollback source');
 await db.query('BEGIN');await db.query("SELECT pg_advisory_xact_lock(hashtextextended('veo-calendar-format-cutover',0))");await db.query(calendarRollbackSql);await db.query('COMMIT');
 await db.query('SELECT app_private.veo_calendar_record($1,$2,$3,false,now(),false)',[page,'rollback-race','2000000000000001']);
 assert.equal((await db.query('SELECT count(*)::int n FROM veo_calendar_messages')).rows[0].n,5002);
 await db.query('BEGIN');await db.query(calendarCutoverSql);await db.query('COMMIT');
 await db.query(calendarRetireSql);
 await db.query('SELECT app_private.veo_calendar_record($1,$2,$3,false,now(),false)',[page,'retired-write','2000000000000001']);
 assert.equal((await db.query('SELECT count(*)::int n FROM veo_calendar_messages')).rows[0].n,5003);
 report.checks.push('rollback includes new writes','cutover again then physical retirement preserves every row','writes work after retirement');
 report.files_sha256=calendarPrepareFiles.map(file=>[file,digest(fs.readFileSync(file))]);report.passed=true;
}catch(error){report.passed=false;report.error=error.message;report.code=error.code;process.exitCode=1;}
finally{
 await db.query('ROLLBACK').catch(()=>{});await writer.query('ROLLBACK').catch(()=>{});
 await db.end().catch(()=>{});await writer.end().catch(()=>{});
 if(databaseCreated){await admin.query('DROP DATABASE '+testDatabase);report.local_test_database_removed=true;}
 await admin.end().catch(()=>{});
 if(started){report.local_server_stopped=(await command(['stop','-D',data,'-m','fast','-w','-t','20'])).code===0;if(!report.local_server_stopped){report.passed=false;process.exitCode=1;}}
 fs.writeFileSync(directory+'/native-local.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
