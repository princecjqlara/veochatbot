// Supervised release and local backfill for the existing VeoBot project.
// New archive movement stays disabled until local, live and restore gates pass.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';
import { runEventArchive, EVENT_ARCHIVE_BUCKET, EVENT_ARCHIVE_BACKUP_BUCKET } from '../src/lib/veo-event-archive-worker.mjs';
import { restoreArchive, sha256 } from '../src/lib/veo-event-archive-codec.mjs';

const mode=process.argv[2];
assert(['validate-local','preflight','apply','enable','disable','status','run','backup','verify-backup','restore-files'].includes(mode),'Choose a release mode');
const directory='.vercel/event-archive-release';fs.mkdirSync(directory,{recursive:true});
const migration='supabase/migrations/202612020002_veo_completed_event_archives.sql';
const codeFiles=[migration,'src/lib/veo-event-archive-codec.mjs','src/lib/veo-event-archive-worker.mjs',
 'src/app/api/cron/event-archives/route.ts','src/app/api/workspace/event-archives/route.ts',
 'src/lib/__tests__/veo-event-archives-sql.test.ts','scripts/release-event-archives.mjs',
 'supabase/migrations/202612030002_veo_lossless_event_retention.sql','scripts/release-lossless-event-retention.mjs',
 'supabase/migrations/202612110003_veo_archive_artifact_cleanup.sql',
 'src/lib/veo-laptop-archive-client.mjs','scripts/lib/laptop-event-archive-store.mjs',
 'scripts/lib/laptop-event-archive-server.mjs','scripts/laptop-event-archives.mjs','scripts/laptop-event-archives.test.mjs',
 'scripts/test-receipt-cleanup.mjs'];
const fingerprint=()=>sha256(Buffer.from(JSON.stringify(codeFiles.map(file=>[file,sha256(fs.readFileSync(file))]))));
const report={at:new Date().toISOString(),mode,fingerprint:fingerprint(),business_rows_deleted:0,source_table_rewrites:0};
const receipt=name=>JSON.parse(fs.readFileSync(directory+'/'+name+'.json','utf8'));
const requireLocal=()=>{const check=receipt('validate-local');assert(check.passed&&check.fingerprint===report.fingerprint,'Matching successful local checks required');};
const localBackup=path.resolve('.vercel/event-archive-backups');

if(mode==='validate-local'){
 try{
  report.checks=[];
  const commands=[['codec',[ 'scripts/event-archive-pilot.test.mjs' ],true],
   ['local-transport',['scripts/event-archive-local.test.mjs'],true],
   ['laptop-service',['scripts/laptop-event-archives.test.mjs'],true],
   ['regression',['scripts/test-receipt-cleanup.mjs']],
   ['types',['node_modules/typescript/bin/tsc','--noEmit','--incremental','false','-p','tsconfig.check.json']],
   ['build',['node_modules/next/dist/bin/next','build']]];
  for(const[name,args,nodeTest]of commands){
   console.log(JSON.stringify({check:name,stage:'running'}));
   const output=fs.openSync(directory+'/check-'+name+'.log','w');
   const child=spawn(process.execPath,nodeTest?['--test',...args]:args,{stdio:['ignore',output,output],windowsHide:true,
    env:{...process.env,NODE_ENV:name==='build'?'production':'test'}});
   let code;try{code=await new Promise((resolve,reject)=>{child.on('exit',resolve);child.on('error',reject);});}finally{fs.closeSync(output);}
   report.checks.push({name,exit_code:code});assert.equal(code,0,'Local '+name+' check failed; inspect its private log');
  }
  assert.equal(fingerprint(),report.fingerprint,'Archive code changed during validation');report.passed=true;
 }catch(error){report.passed=false;report.error=error.message;process.exitCode=1;}
 fs.writeFileSync(directory+'/validate-local.json',JSON.stringify(report,null,2));
 console.log(JSON.stringify(report));
}else if(mode==='verify-backup'){
 const manifest=JSON.parse(fs.readFileSync(path.join(localBackup,'manifest.json'),'utf8'));
 let verified=0;
 for(const m of manifest.archives){
  assert(/^[a-f0-9-]{36}$/.test(m.id));
  const bytes=fs.readFileSync(path.join(localBackup,m.id+'.gz'));
  assert.equal(sha256(bytes),m.compressed_sha256);
  await restoreArchive(bytes,{...m,sha256:m.raw_sha256});verified++;
 }
 console.log(JSON.stringify({passed:true,local_archives_verified:verified,complete_snapshot:manifest.complete===true}));
}else{
 const env=parseEnv(fs.readFileSync('.env.local','utf8'));
 const project=env.VEO_DATABASE_PROJECT_REF || new URL(env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL).hostname.split('.')[0];
 const target=assertProjectCredentials(env,project);report.project=project;
 const db=new pg.Client({connectionString:target.connectionString,ssl:{rejectUnauthorized:false},
  application_name:'veo-event-archive-'+mode,connectionTimeoutMillis:8000,query_timeout:12000});db.on('error',()=>{});
 const api=createClient(env.NEXT_PUBLIC_SUPABASE_URL,env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false},
  global:{fetch:(url,options)=>fetch(url,{...options,signal:AbortSignal.timeout(10000)})}});
 const sql=fs.readFileSync(migration,'utf8').replace(/\r\n?/g,'\n').replace(/^\s*(BEGIN|COMMIT);\s*$/gm,'');
 const installed=async()=>!!(await db.query("SELECT to_regclass('app_private.veo_event_archive_control') name")).rows[0].name;
 async function capacity(){
  const h=(await db.query('SELECT veo_storage_status() health')).rows[0].health;report.health=h;
  assert(h.metrics_fresh&&h.resource_metrics_fresh&&h.resource_pressure===false,'DEFER: fresh healthy resources required');
  assert(h.resources.memory_available_bytes>=96*1048576&&h.resources.load_5m<=h.resources.cpu_count*1.25
    &&h.resources.load_1m<=h.resources.cpu_count&&h.disk_available_bytes>544*1048576,'DEFER: host headroom required');
 }
 async function buckets(){
  for(const bucket of [EVENT_ARCHIVE_BUCKET,EVENT_ARCHIVE_BACKUP_BUCKET]){
   let existing=await api.storage.getBucket(bucket);
   if(existing.error){
    assert(/not found|does not exist/i.test(existing.error.message),'Cannot inspect private archive bucket');
    const created=await api.storage.createBucket(bucket,{public:false,fileSizeLimit:262144,allowedMimeTypes:['application/gzip']});
    assert(!created.error,'Cannot create private archive bucket');existing=await api.storage.getBucket(bucket);
   }
   assert(!existing.error&&existing.data.public===false,'Archive bucket must remain private');
  }
 }
 async function restoreProbe(){
  const name='release-probes/'+randomUUID()+'.gz',raw=Buffer.from('Synthetic archive restore probe\n'),bytes=gzipSync(raw,{level:1});
  const locations=[];
  try{
   for(const bucket of [EVENT_ARCHIVE_BUCKET,EVENT_ARCHIVE_BACKUP_BUCKET]){
    locations.push(bucket);
    const saved=await api.storage.from(bucket).upload(name,bytes,{contentType:'application/gzip',upsert:false,cacheControl:'0'});
    assert(!saved.error,'Restore probe upload failed');
    const downloaded=await api.storage.from(bucket).download(name);assert(!downloaded.error,'Restore probe download failed');
    const content=Buffer.from(await downloaded.data.arrayBuffer());assert(content.equals(bytes)&&gunzipSync(content).equals(raw),'Restore probe bytes differ');
    const response=await fetch(env.NEXT_PUBLIC_SUPABASE_URL+'/storage/v1/object/public/'+bucket+'/'+name,{signal:AbortSignal.timeout(8000)});
    await response.arrayBuffer();assert(!response.ok,'Archive probe is publicly readable');
   }
   return sha256(bytes);
  }finally{
   for(const bucket of locations){const removed=await api.storage.from(bucket).remove([name]);assert(!removed.error,'Restore probe cleanup needs attention');}
  }
 }
 try{
  await db.connect();await db.query("SET statement_timeout='8s';SET lock_timeout='500ms';SET timezone='UTC';SET jit=off;SET work_mem='2MB';SET max_parallel_workers_per_gather=0");
  if(mode==='status'){
   report.installed=await installed();
   if(report.installed)report.state=(await db.query('SELECT enabled,archived_rows,last_commit_at,backup_verified_at,lease_until FROM app_private.veo_event_archive_control')).rows[0];
  }else if(mode==='disable'){
   assert(await installed(),'Archive schema is not installed');
   await db.query('UPDATE app_private.veo_event_archive_control SET enabled=false WHERE singleton');report.new_movement_disabled=true;
  }else if(mode==='preflight'){
   requireLocal();await capacity();
   assert(!(await installed()),'Archive schema already installed; use status');
   await db.query('BEGIN');
   try{
    await db.query(sql);
    assert.equal((await db.query('SELECT enabled FROM app_private.veo_event_archive_control')).rows[0].enabled,false);
    assert.equal((await db.query("SELECT has_function_privilege('authenticated','veo_event_archive_commit(uuid,uuid,text[],text,text)','EXECUTE') allowed")).rows[0].allowed,false);
   }finally{await db.query('ROLLBACK');}
   report.rolled_back_schema_probe=true;
  }else if(mode==='apply'){
   requireLocal();const preflight=receipt('preflight');
   assert(preflight.passed&&preflight.fingerprint===report.fingerprint&&Date.now()-Date.parse(preflight.at)<3600000,'Recent matching preflight required');
   await capacity();
   if(!(await installed())){
    await db.query('BEGIN');try{await db.query(sql);await db.query('COMMIT');}catch(error){await db.query('ROLLBACK');throw error;}
   }
   await buckets();report.installed=true;report.enabled=(await db.query('SELECT enabled FROM app_private.veo_event_archive_control')).rows[0].enabled;
   assert.equal(report.enabled,false,'Installation must remain disabled');
  }else if(mode==='enable'){
   requireLocal();await capacity();assert(await installed(),'Apply archive schema first');
   const live=fs.readdirSync('.vercel').filter(name=>name.startsWith('archive-pilot-')).map(name=>'.vercel/'+name+'/report.json')
    .filter(file=>fs.existsSync(file)).map(file=>JSON.parse(fs.readFileSync(file,'utf8')))
    .find(r=>r.passed&&r.project===project&&Date.now()-Date.parse(r.finished_at)<86400000);
   assert(live,'A recent successful PostgreSQL 17/private-Storage pilot is required');
   for(const route of ['/api/cron/event-archives','/api/workspace/event-archives']){
    const response=await fetch('https://veoworkspace2.vercel.app'+route,{signal:AbortSignal.timeout(10000),redirect:'manual'});
    await response.text();assert.equal(response.status,401,'Deploy the authenticated archive routes before enabling movement');
   }
   await buckets();report.restore_probe_sha256=await restoreProbe();await capacity();
   await db.query(`UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=clock_timestamp(),
    backup_reference=$1 WHERE singleton`,['two-private-copy-restore:'+report.restore_probe_sha256]);
   report.enabled=true;
  }else if(mode==='run'){
   requireLocal();await capacity();assert(await installed(),'Apply schema first');
   report.result=await runEventArchive(api,{enabled:true,manual:true,maxBatches:4,maxMs:20000});
   report.business_rows_deleted=report.result.archived_rows;
  }else if(mode==='backup'||mode==='restore-files'){
   assert(await installed(),'Archive schema not installed');await capacity();
   fs.mkdirSync(localBackup,{recursive:true});const file=path.join(localBackup,'manifest.json');
   if(mode==='backup'){
    const prior=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{project,archives:[]};
    assert.equal(prior.project,project,'Backup project differs');
    const archives=(await db.query("SELECT * FROM app_private.veo_event_archives WHERE state='committed' ORDER BY archive_number")).rows;
    let copied=0;
    for(const m of archives){
     const destination=path.join(localBackup,m.id+'.gz');assert(path.dirname(destination)===localBackup&&/^[a-f0-9-]{36}$/.test(m.id));
     if(fs.existsSync(destination)){
      assert.equal(sha256(fs.readFileSync(destination)),m.compressed_sha256,'Local backup changed');
     }else{
      if(copied>=64)break;
      let bytes;
      for(const bucket of [EVENT_ARCHIVE_BUCKET,EVENT_ARCHIVE_BACKUP_BUCKET]){
       const downloaded=await api.storage.from(bucket).download(m.object_path);
       if(downloaded.error)continue;const candidate=Buffer.from(await downloaded.data.arrayBuffer());
       if(sha256(candidate)===m.compressed_sha256){bytes=candidate;break;}
      }
      assert(bytes,'No verified archive file available');await restoreArchive(bytes,{...m,sha256:m.raw_sha256});
      fs.writeFileSync(destination,bytes,{flag:'wx'});copied++;
     }
     if(!prior.archives.some(item=>item.id===m.id))prior.archives.push(m);
    }
    prior.at=new Date().toISOString();prior.complete=archives.every(m=>prior.archives.some(item=>item.id===m.id));
    fs.writeFileSync(file,JSON.stringify(prior,null,2));report.backup={copied,archives:prior.archives.length,complete:prior.complete};
   }else{
    const saved=JSON.parse(fs.readFileSync(file,'utf8'));assert.equal(saved.project,project);await buckets();let restored=0;
    for(const m of saved.archives){
     assert(/^[a-f0-9-]{36}$/.test(m.id));const bytes=fs.readFileSync(path.join(localBackup,m.id+'.gz'));
     assert.equal(sha256(bytes),m.compressed_sha256);await restoreArchive(bytes,{...m,sha256:m.raw_sha256});
     const current=(await db.query("SELECT compressed_sha256,object_path FROM app_private.veo_event_archives WHERE id=$1 AND state='committed'",[m.id])).rows[0];
     assert(current&&current.compressed_sha256===m.compressed_sha256&&current.object_path===m.object_path,'Current archive identity differs from backup');
     for(const bucket of [EVENT_ARCHIVE_BUCKET,EVENT_ARCHIVE_BACKUP_BUCKET]){
      const existing=await api.storage.from(bucket).download(m.object_path);
      if(!existing.error){assert.equal(sha256(Buffer.from(await existing.data.arrayBuffer())),m.compressed_sha256,'Existing file differs; retain for investigation');continue;}
      assert(/not found|does not exist/i.test(existing.error.message||''),'Storage unavailable; do not overwrite');
      const put=await api.storage.from(bucket).upload(m.object_path,bytes,{contentType:'application/gzip',upsert:false});assert(!put.error);
      const check=await api.storage.from(bucket).download(m.object_path);assert(!check.error&&Buffer.from(await check.data.arrayBuffer()).equals(bytes));restored++;
     }
    }
    report.files_restored=restored;
   }
  }
  report.passed=true;
 }catch(error){report.passed=false;report.error=error.message;report.code=error.code;report.deferred=error.message.startsWith('DEFER:');process.exitCode=1;}
 finally{await db.end().catch(()=>{});report.finished_at=new Date().toISOString();
  fs.writeFileSync(directory+'/'+mode+(report.passed?'':'-attempt')+'.json',JSON.stringify(report,null,2));
  console.log(JSON.stringify({mode,passed:report.passed,deferred:report.deferred,installed:report.installed,enabled:report.enabled,
   result:report.result,backup:report.backup,error:report.error,code:report.code}));}
}
