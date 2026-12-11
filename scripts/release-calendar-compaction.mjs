import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {parseEnv} from 'node:util';
import {spawn} from 'node:child_process';
import pg from 'pg';
import {assertProjectCredentials,digest} from './lib/database-migration-safety.mjs';
import {archiveCapacityAvailable} from './lib/event-archive-local.mjs';
import {backupCalendar,verifyCalendarBackup} from './lib/calendar-compaction-backup.mjs';
import {calendarPrepareFiles,calendarFunctionNames,patchCalendarReader,calendarCutoverSql,calendarRollbackSql,calendarRetireSql,calendarReconcileLiveSql} from './lib/calendar-compaction.mjs';
const mode=process.argv[2];
assert(['validate-local','preflight','install','backup','run','status','compact-indexes','cutover','verify-live','rollback','retire'].includes(mode),'Choose a calendar compaction mode');
const directory='.vercel/calendar-compaction';fs.mkdirSync(directory,{recursive:true});
const fingerprintFiles=[...calendarPrepareFiles,'scripts/lib/calendar-compaction.mjs','scripts/lib/calendar-compaction-backup.mjs','src/lib/__tests__/veo-calendar-compaction-sql.test.ts','scripts/test-calendar-compaction-pg17.mjs'];
const fingerprint=digest(JSON.stringify(fingerprintFiles.map(file=>[file,digest(fs.readFileSync(file))])));
const report={at:new Date().toISOString(),mode,fingerprint,business_records_lost:0,project:'mjuluaqrvbnycisnarzi'};
const read=name=>JSON.parse(fs.readFileSync(directory+'/'+name+'.json','utf8'));
const sqlFile=file=>fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n').replace(/^\s*(BEGIN|COMMIT);\s*$/gm,'');
function requireLocal(){const check=read('validate-local');assert(check.passed&&check.fingerprint===fingerprint,'Matching local migration validation required');}
function save(name){fs.writeFileSync(directory+'/'+name+'.json',JSON.stringify(report,null,2));}
if(mode==='validate-local'){
 report.checks=[];
 try{
  for(const[name,args]of[
   ['native',['scripts/test-calendar-compaction-pg17.mjs']],
   ['native-grouped',['scripts/test-calendar-compaction-grouped-pg17.mjs']],
   ['regression',['node_modules/vitest/vitest.mjs','run','src/lib/__tests__/veo-calendar-compaction-sql.test.ts','src/lib/__tests__/veo-calendar-sql.test.ts','src/lib/__tests__/veo-employee-profile-sql.test.ts','src/lib/__tests__/veo-event-lane-storage-sql.test.ts','--maxWorkers=1','--minWorkers=1']],
   ['types',['node_modules/typescript/bin/tsc','--noEmit','--incremental','false','-p','tsconfig.check.json']]
  ]){
   console.log(JSON.stringify({check:name,stage:'running'}));
   const fd=fs.openSync(directory+'/validate-'+name+'.log','w'),child=spawn(process.execPath,args,{windowsHide:true,env:{...process.env,NODE_ENV:'test'},stdio:['ignore',fd,fd]});
   let code;try{code=await new Promise((resolve,reject)=>{child.on('exit',resolve);child.on('error',reject);});}finally{fs.closeSync(fd);}
   report.checks.push({name,exit_code:code});assert.equal(code,0,'Validation failed: '+name);
  }report.passed=true;
 }catch(error){report.passed=false;report.error=error.message;process.exitCode=1;}
 report.finished_at=new Date().toISOString();save('validate-local');console.log(JSON.stringify(report));process.exit(process.exitCode||0);
}
const env=parseEnv(fs.readFileSync('.env.local','utf8')),target=assertProjectCredentials(env,report.project);
const db=new pg.Client({connectionString:target.connectionString,ssl:{rejectUnauthorized:false},application_name:'veo-calendar-compaction-'+mode,connectionTimeoutMillis:8000,query_timeout:65000});db.on('error',()=>{});
let transaction=false,sessionMaintenance=false;
async function capacity(overlap=false){
 const h=(await db.query('SELECT veo_storage_status() h')).rows[0].h;report.health=h;
 assert(archiveCapacityAvailable(h),'DEFER: current memory, CPU or monitoring requires deferral');
 if(overlap){
  const source=Number((await db.query("SELECT pg_total_relation_size('public.veo_calendar_messages')::text bytes")).rows[0].bytes);
  const exists=!!(await db.query("SELECT to_regclass('app_private.veo_calendar_messages_compact') name")).rows[0].name;
  const candidate=exists?Number((await db.query("SELECT pg_total_relation_size('app_private.veo_calendar_messages_compact')::text bytes")).rows[0].bytes):0;
  assert(h.disk_available_bytes>544*1048576+Math.max(0,source*1.2-candidate)*1.5+16*1048576,'DEFER: migration overlap disk reserve required');
 }return h;
}
async function state(){return(await db.query('SELECT * FROM app_private.veo_calendar_compact_control WHERE singleton')).rows[0];}
async function installed(){return!!(await db.query("SELECT to_regclass('app_private.veo_calendar_compact_control') name")).rows[0].name;}
async function sourceShape(table){
 assert(['public.veo_calendar_messages','app_private.veo_calendar_messages_rollback'].includes(table));
 const columns=(await db.query('SELECT attname,format_type(atttypid,atttypmod) type,attnotnull FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum',[table])).rows;
 assert.deepEqual(columns,[['page_id','uuid'],['message_id','text'],['client_psid','text'],['direction','text'],['occurred_at','timestamp with time zone'],['source','text']].map(([attname,type])=>({attname,type,attnotnull:true})),'Calendar source columns changed; preserve original table');
 assert.equal((await db.query('SELECT 1 FROM pg_constraint WHERE confrelid=$1::regclass',[table])).rowCount,0,'Calendar source gained a referencing foreign key');
 assert.equal((await db.query("SELECT 1 FROM pg_depend WHERE refclassid='pg_class'::regclass AND refobjid=$1::regclass AND classid='pg_rewrite'::regclass",[table])).rowCount,0,'Calendar source gained a dependent view');
}
async function functionState(){return(await db.query('SELECT oid::regprocedure::text signature,pg_get_functiondef(oid) definition,prosrc,proowner,proacl::text,proconfig,prosecdef FROM pg_proc WHERE oid=ANY($1::regprocedure[]) ORDER BY oid::regprocedure::text',[calendarFunctionNames])).rows;}
async function begin(){await db.query('BEGIN');transaction=true;}
async function commit(){await db.query('COMMIT');transaction=false;}
async function locks(){
 assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held,'DEFER: schema maintenance busy');
 const previous=(await db.query('SHOW lock_timeout')).rows[0].lock_timeout;
 await db.query("SET LOCAL lock_timeout='250ms'");
 await db.query("SELECT pg_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0))");
 await db.query("SELECT set_config('lock_timeout',$1,true)",[previous]);
}
async function cutoverLocks(){
 await locks();assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('veo-calendar-format-cutover',0)) held")).rows[0].held,'DEFER: calendar writer active');
 await db.query('LOCK TABLE public.veo_calendar_messages,app_private.veo_calendar_messages_compact IN ACCESS EXCLUSIVE MODE NOWAIT');
}
async function recordMigration(file){await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3) ON CONFLICT(filename) DO NOTHING',[path.basename(file),digest(fs.readFileSync(file)),report.project]);}
function nodes(plan){return[plan,...(plan.Plans||[]).flatMap(nodes)];}
async function copyCanary(){
 const query='WITH batch AS MATERIALIZED(SELECT * FROM public.veo_calendar_messages WHERE $1::uuid IS NULL OR(page_id,message_id)>($1::uuid,$2::text) ORDER BY page_id,message_id LIMIT 250 FOR SHARE NOWAIT) SELECT count(*) FROM batch';
 const plan=(await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+query,[null,null])).rows[0]['QUERY PLAN'][0];
 assert(!nodes(plan.Plan).some(n=>n['Node Type']==='Seq Scan'&&n['Relation Name']==='veo_calendar_messages'),'Backfill canary requires a full source scan');
 assert(plan['Execution Time']<500,'Backfill canary exceeds query budget');return{execution_ms:plan['Execution Time'],node_types:nodes(plan.Plan).map(n=>n['Node Type'])};
}
async function readerCanaries(){
 const pages=(await db.query('SELECT id FROM pages WHERE veo_enabled ORDER BY id LIMIT 2')).rows.map(r=>r.id);
 const old=(await db.query("SELECT to_regclass('app_private.veo_calendar_messages_rollback') name")).rows[0].name?'app_private.veo_calendar_messages_rollback':'public.veo_calendar_messages';
 const build=(table,packed)=>"SELECT (m.occurred_at AT TIME ZONE 'Asia/Manila')::date::text work_date,count(*)::int inbound,count(*) FILTER(WHERE EXISTS(SELECT 1 FROM "+table+" r WHERE r.page_id=m.page_id AND r.client_psid=m.client_psid AND "+(packed?'r.outbound':"r.direction='out'")+" AND r.occurred_at>=m.occurred_at AND r.occurred_at<(((m.occurred_at AT TIME ZONE 'Asia/Manila')::date+1)::timestamp AT TIME ZONE 'Asia/Manila')))::int answered FROM "+table+" m WHERE m.page_id=ANY($1::uuid[]) AND "+(packed?'NOT m.outbound':"m.direction='in'")+" AND m.occurred_at>='2026-12-01' AND m.occurred_at<'2027-01-01' GROUP BY 1 ORDER BY 1";
 await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');transaction=true;
 try{
  const results=[];for(const query of [build(old,false),build('app_private.veo_calendar_messages_compact',true)]){
   const rows=(await db.query(query,[pages])).rows,plan=(await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+query,[pages])).rows[0]['QUERY PLAN'][0];
   assert(plan['Execution Time']<1000,'Monthly response canary exceeded execution budget');
   assert(!nodes(plan.Plan).some(n=>n['Temp Read Blocks']>0||n['Temp Written Blocks']>0),'Monthly response canary spilled to disk');
   results.push({sha256:digest(JSON.stringify(rows)),days:rows.length,execution_ms:plan['Execution Time']});
  }assert.equal(results[0].sha256,results[1].sha256,'Monthly response counts differ');await commit();return results;
 }catch(error){await db.query('ROLLBACK');transaction=false;throw error;}
}
try{
 await db.connect();await db.query("SET statement_timeout='8s';SET lock_timeout='500ms';SET idle_in_transaction_session_timeout='15s';SET timezone='UTC';SET datestyle='ISO,YMD';SET work_mem='2MB';SET maintenance_work_mem='4MB';SET jit=off;SET max_parallel_workers_per_gather=0;SET max_parallel_maintenance_workers=0");
 if(mode==='status'){report.installed=await installed();report.state=report.installed?await state():null;report.health=await capacity().catch(()=>report.health);}
 else{
  requireLocal();
  if(mode==='preflight'){
   assert(!await installed(),'Already installed; use status/run');await capacity(true);report.functions_before=await functionState();assert.equal(report.functions_before.length,4);
   await sourceShape('public.veo_calendar_messages');
   for(const f of report.functions_before.filter(f=>/veo_calendar_inputs|veo_employee_profile_before_performance/.test(f.signature)))patchCalendarReader(f.definition);
   report.copy_canary=await copyCanary();await begin();await locks();
   try{for(const file of calendarPrepareFiles)await db.query(sqlFile(file));assert.equal((await state()).enabled,false);assert.equal((await db.query('SELECT count(*)::int n FROM app_private.veo_calendar_messages_compact')).rows[0].n,0);report.prepared_functions=await functionState();}
   finally{await db.query('ROLLBACK');transaction=false;}
   assert.deepEqual(await functionState(),report.functions_before);report.rolled_back=true;
  }else if(mode==='install'){
   const pre=read('preflight');assert(pre.passed&&pre.fingerprint===fingerprint&&Date.now()-Date.parse(pre.at)<3600000,'Recent matching preflight required');
   assert(!await installed(),'Preserve installed migration');await capacity(true);assert.deepEqual(await functionState(),pre.functions_before,'Calendar implementation changed');
   await begin();await locks();for(const file of calendarPrepareFiles){await db.query(sqlFile(file));await recordMigration(file);}await commit();report.installed=true;report.state=await state();
  }else if(mode==='backup'){
   const c=await state();assert(['copy','ready','live'].includes(c.phase),'Invalid backup phase');await capacity();
   const filename=path.resolve(directory+'/calendar-'+c.phase+'-'+report.at.replace(/\D/g,'')+'.jsonl.gz');
   await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');transaction=true;
   report.backup=await backupCalendar(db,c.phase==='live'?'app_private.veo_calendar_messages_rollback':'public.veo_calendar_messages',filename,()=>capacity());
   await commit();report.backup.file=filename;report.backup.consistent_snapshot=true;report.backup.verified=true;
   await db.query('UPDATE app_private.veo_calendar_compact_control SET backup_reference=$1,backup_verified_at=clock_timestamp(),backup_rows=$2 WHERE singleton',[filename,report.backup.rows]);
  }else if(mode==='run'){
   const c=await state();assert(c.backup_verified_at&&fs.existsSync(c.backup_reference),'Verified source backup required');
   assert(['copy','verify_source','verify_target','ready'].includes(c.phase),'Migration is already live');
   await capacity();await db.query('UPDATE app_private.veo_calendar_compact_control SET enabled=true WHERE singleton');
   const grouped=read('native-grouped-local');assert(grouped.passed&&grouped.local_server_stopped,'Grouped native concurrency check required');
   assert.deepEqual(grouped.files_sha256,calendarPrepareFiles.map(file=>[file,digest(fs.readFileSync(file))]));
   const deadline=Date.now()+45000;report.steps=0;report.rows=0;const times=[];
   while(Date.now()<deadline&&report.steps<500){
    try{const start=performance.now(),results=(await db.query('SELECT app_private.veo_calendar_compact_step() r FROM generate_series(1,4)')).rows.map(row=>row.r);times.push(performance.now()-start);
     for(const r of results){report.steps++;report.rows+=r.rows||0;if(r.finished)report.finished_phase=r.phase;}
     if(report.finished_phase)break;}
    catch(error){if(['55P03','57014','40P01'].includes(error.code)){report.deferred=true;report.deferral_code=error.code;
     report.deferral_reason=[['Archive deferred for database capacity','resources'],['Calendar copy deferred for migration overlap','disk_overlap'],['lock timeout','lock_timeout'],['could not obtain lock','row_busy'],['statement timeout','query_deadline']].find(([needle])=>error.message.includes(needle))?.[1]||'database_capacity';break;}throw error;}
   }times.sort((a,b)=>a-b);report.batch_ms={median:times[Math.floor(times.length*.5)],max:times.at(-1)};report.state=await state();
  }else if(mode==='compact-indexes'){
   assert((await state()).phase==='ready','Finish all data reconciliation before compacting candidate indexes');
   const names=['veo_calendar_messages_compact_pkey','veo_calendar_compact_date','veo_calendar_compact_conversation'];report.indexes=[];
   const inspect=async name=>(await db.query("SELECT i.oid,i.relname,x.indrelid,t.relfilenode heap_file,i.relowner,x.indisvalid valid,x.indisready ready,x.indislive live,x.indisprimary primary_key,x.indisunique unique_key,x.indisreplident replica_identity,pg_get_indexdef(i.oid) definition,pg_relation_size(i.oid)::text bytes FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_class t ON t.oid=x.indrelid WHERE i.oid=to_regclass($1)",['app_private.'+name])).rows[0];
   for(const name of names){
    const before=await inspect(name);assert(before?.valid&&before.ready&&before.live&&!before.replica_identity,'Candidate index unavailable');
    const h=await capacity();assert(h.disk_available_bytes>544*1048576+2*Number(before.bytes),'DEFER: index rebuild temporary reserve required');
    assert.equal((await db.query('SELECT 1 FROM pg_stat_progress_create_index')).rowCount,0,'Another index build active');
    assert.equal((await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND xact_start<clock_timestamp()-interval '15 seconds' LIMIT 1")).rowCount,0,'DEFER: older snapshot may delay online index rebuild');
    sessionMaintenance=(await db.query("SELECT pg_try_advisory_lock(hashtextextended('veo-heavy-background-capacity',0)) held")).rows[0].held;
    assert(sessionMaintenance,'DEFER: maintenance busy');
    try{
     await db.query("SET statement_timeout='45s'");await db.query('REINDEX INDEX CONCURRENTLY app_private.'+name);await db.query("SET statement_timeout='8s'");
     const after=await inspect(name);
     for(const key of ['indrelid','heap_file','relowner','primary_key','unique_key','replica_identity','definition'])assert.deepEqual(after[key],before[key],'Candidate index property changed');
     assert(after.valid&&after.ready&&after.live,'Rebuilt candidate index invalid');
     report.indexes.push({name,before_bytes:Number(before.bytes),after_bytes:Number(after.bytes),reclaimed_bytes:Number(before.bytes)-Number(after.bytes)});
    }finally{await db.query("SELECT pg_advisory_unlock(hashtextextended('veo-heavy-background-capacity',0))").catch(()=>{});sessionMaintenance=false;}
   }
  }else if(mode==='cutover'){
   assert.equal(Number(fs.readFileSync(directory+'/full-regression-exit.txt','utf8').trim()),0,'Successful complete regression gate required');
   const proof=read('reader-proof');assert(proof.passed&&proof.temporary_functions_rolled_back&&Date.now()-Date.parse(proof.finished_at)<3600000,'Recent identical live calendar and employee reader results required');
   const c=await state();assert(c.phase==='ready'&&c.verified_at&&c.backup_verified_at&&c.backup_rows>0,'Full reconciliation and backup required');
   assert(Date.now()-Date.parse(c.verified_at)<3600000,'Reconciliation too old');assert.equal((await verifyCalendarBackup(c.backup_reference)).rows,Number(c.backup_rows));
   report.reader_canaries=await readerCanaries();await capacity();
   report.source_bytes=Number((await db.query("SELECT pg_total_relation_size('public.veo_calendar_messages') bytes")).rows[0].bytes);
   report.target_bytes=Number((await db.query("SELECT pg_total_relation_size('app_private.veo_calendar_messages_compact') bytes")).rows[0].bytes);
   assert(report.target_bytes<report.source_bytes*.9,'Compact layout must demonstrate at least 10% net relation reduction');
   await begin();await cutoverLocks();
   await sourceShape('public.veo_calendar_messages');
   const savedFunctions=(await db.query('SELECT * FROM app_private.veo_calendar_compact_functions ORDER BY signature')).rows,current=await functionState();
   const prepared=read('preflight').prepared_functions;
   for(const f of current.filter(f=>/veo_calendar_capture_message|veo_calendar_outbound_inserted/.test(f.signature))){
    assert.deepEqual(f,prepared.find(p=>p.signature===f.signature),'Calendar writer changed during backfill');
   }
   const mirrors=(await db.query("SELECT tgname,tgenabled FROM pg_trigger WHERE tgrelid='public.veo_calendar_messages'::regclass AND tgname IN('veo_calendar_compact_mirror','veo_calendar_compact_truncate') ORDER BY tgname")).rows;
   assert(mirrors.length===2&&mirrors.every(t=>t.tgenabled==='A'),'Source synchronization triggers must remain active');
   for(const f of savedFunctions.filter(f=>/veo_calendar_inputs|veo_employee_profile_before_performance/.test(f.signature)))assert.equal(current.find(r=>r.signature===f.signature)?.prosrc,f.source,'Reader changed during backfill');
   await db.query(calendarCutoverSql);
   for(const f of savedFunctions.filter(f=>/veo_calendar_inputs|veo_employee_profile_before_performance/.test(f.signature)))await db.query(patchCalendarReader(f.definition));
   await commit();report.cutover=true;report.state=await state();
  }else if(mode==='rollback'){
   assert((await state()).phase==='live','Only preserved live source supports immediate rollback');await capacity();await begin();await cutoverLocks();
   const originals=(await db.query("SELECT definition FROM app_private.veo_calendar_compact_functions WHERE signature LIKE 'veo_calendar_inputs(%' OR signature LIKE 'veo_employee_profile_before_performance(%'")).rows;
   await db.query(calendarRollbackSql);for(const f of originals)await db.query(f.definition);await commit();report.rolled_back=true;
  }else if(mode==='verify-live'){
   assert((await state()).phase==='live','Cutover required');await capacity();report.reader_canaries=await readerCanaries();
   const cutoverAt=(await state()).cutover_at;report.cutover_at=cutoverAt;
   let page=null,mid=null,count=0;
   if(fs.existsSync(directory+'/verify-live-attempt.json')){
    const prior=read('verify-live-attempt');if(prior.fingerprint===fingerprint&&String(prior.cutover_at)===JSON.stringify(cutoverAt).slice(1,-1)&&prior.checkpoint){page=prior.checkpoint.page;mid=prior.checkpoint.mid;count=prior.checkpoint.rows;}
   }
   const deadline=Date.now()+90000;
   while(Date.now()<deadline){if(count%10000===0)await capacity();const c=(await db.query(calendarReconcileLiveSql,[page,mid])).rows[0];assert.equal(c.mismatches,0,'Live reconciliation differs');if(!c.rows){report.complete=true;break;}count+=c.rows;page=c.last_page;mid=c.last_mid;report.checkpoint={page,mid,rows:count};}
   assert(report.complete,'Verification deadline; original retained');report.verified_rows=count;
   report.triggers=(await db.query("SELECT tgname,tgenabled FROM pg_trigger WHERE tgrelid='app_private.veo_calendar_messages_compact'::regclass AND NOT tgisinternal ORDER BY tgname")).rows;
   assert(report.triggers.some(t=>t.tgname==='veo_calendar_compact_reverse'&&t.tgenabled==='A'));
   await db.query('UPDATE app_private.veo_calendar_compact_control SET live_verified_at=clock_timestamp() WHERE singleton');
  }else if(mode==='retire'){
   const c=await state(),live=read('verify-live');assert(c.phase==='live'&&c.live_verified_at,'Live reconciliation required');
   assert(live.passed&&live.complete&&live.fingerprint===fingerprint&&Date.now()-Date.parse(live.finished_at)<3600000,'Recent complete live verification required');
   const app=read('application-checks');assert(app.passed&&Date.now()-Date.parse(app.at)<3600000,'Recent normal application checks required');
   const backup=read('backup');assert(backup.passed&&backup.backup.verified&&backup.backup.consistent_snapshot&&backup.backup.file===c.backup_reference&&backup.backup.rows>=live.verified_rows,'Current complete source backup required');
   assert.deepEqual(await verifyCalendarBackup(c.backup_reference),{rows:backup.backup.rows,raw_bytes:backup.backup.raw_bytes,raw_sha256:backup.backup.raw_sha256,compressed_bytes:backup.backup.compressed_bytes});
   const restore=read('restore-backup');assert(restore.passed&&restore.raw_sha256===backup.backup.raw_sha256&&restore.rows===backup.backup.rows,'Full native backup restore required');
   await capacity();report.source_bytes=Number((await db.query("SELECT pg_total_relation_size('app_private.veo_calendar_messages_rollback') bytes")).rows[0].bytes);
   report.target_bytes=Number((await db.query("SELECT pg_total_relation_size('app_private.veo_calendar_messages_compact') bytes")).rows[0].bytes);
   report.database_before=Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes);
   await begin();await cutoverLocks();await db.query('LOCK TABLE app_private.veo_calendar_messages_rollback IN ACCESS EXCLUSIVE MODE NOWAIT');assert.equal((await state()).phase,'live');
   await sourceShape('app_private.veo_calendar_messages_rollback');
   const reverse=(await db.query("SELECT tgname,tgenabled FROM pg_trigger WHERE tgrelid='app_private.veo_calendar_messages_compact'::regclass AND tgname IN('veo_calendar_compact_reverse','veo_calendar_compact_reverse_truncate')")).rows;
   assert(reverse.length===2&&reverse.every(t=>t.tgenabled==='A'),'Rollback synchronization must remain active through retirement');
   await db.query(calendarRetireSql);await commit();report.retired=true;report.database_after=Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes);report.net_calendar_reduction_bytes=report.source_bytes-report.target_bytes;
  }
 }report.passed=true;
}catch(error){
 if(transaction){await db.query('ROLLBACK').catch(()=>{});transaction=false;}
 report.passed=false;report.error=error.message;report.code=error.code;report.deferred=report.deferred||error.message.startsWith('DEFER:')||['55P03','57014','40P01'].includes(error.code);process.exitCode=1;
}finally{
 if(sessionMaintenance)await db.query("SELECT pg_advisory_unlock(hashtextextended('veo-heavy-background-capacity',0))").catch(()=>{});
 await db.end().catch(()=>{});report.finished_at=new Date().toISOString();save(mode+(report.passed?'':'-attempt'));
 console.log(JSON.stringify({mode,passed:report.passed,deferred:report.deferred,installed:report.installed,cutover:report.cutover,retired:report.retired,steps:report.steps,rows:report.rows,
 state:report.state?{phase:report.state.phase,copied_rows:report.state.copied_rows,verified_source_rows:report.state.verified_source_rows,verified_target_rows:report.state.verified_target_rows}:undefined,
  backup:report.backup,deferral_reason:report.deferral_reason,net_calendar_reduction_bytes:report.net_calendar_reduction_bytes,error:report.error,code:report.code}));
}
