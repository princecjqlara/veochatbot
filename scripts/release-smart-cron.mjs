// Installs only the shared read-only probe. No queue claims or business writes.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {parseEnv} from 'node:util';
import pg from 'pg';
import {assertProjectCredentials,digest} from './lib/database-migration-safety.mjs';
const mode=process.argv[2];assert(['preflight','apply','verify'].includes(mode),'Choose preflight, apply or verify');
const directory='.vercel/smart-cron';fs.mkdirSync(directory,{recursive:true});
const file='supabase/migrations/202612040001_veo_scheduler_work_probe.sql',original=fs.readFileSync(file,'utf8');
const hash=digest(original),sql=original.replace(/\r\n?/g,'\n').replace(/^[ \t]*(?:BEGIN|COMMIT);[ \t]*$/gm,'');
const env=parseEnv(fs.readFileSync('.env.local','utf8')),target=assertProjectCredentials(env,'mjuluaqrvbnycisnarzi');
const db=new pg.Client({connectionString:env.DATABASE_POOLER_URL_6543||target.connectionString,ssl:{rejectUnauthorized:false},connectionTimeoutMillis:8000,query_timeout:8000,application_name:'veo-smart-cron-'+mode});db.on('error',()=>{});
const report={at:new Date().toISOString(),mode,project:target.project,sha256:hash,passed:false,businessWrites:0,jobEndpointsInvoked:0};
try{
 await db.connect();
 const existing=(await db.query("SELECT pg_get_functiondef(oid) definition FROM pg_proc WHERE oid=to_regprocedure('public.veo_scheduler_work()')")).rows[0]?.definition||null;
 if(mode==='apply'){
  const p=JSON.parse(fs.readFileSync(directory+'/preflight.json','utf8'));
  const tests=JSON.parse(fs.readFileSync('.vercel/smart-cron-tests.json','utf8'));
  assert(p.passed&&p.sha256===hash&&Date.now()-Date.parse(p.at)<3600000,'A recent matching preflight is required');
  assert(tests.success&&tests.numFailedTests===0&&tests.numPassedTests>=60,'Focused coordinator and SQL tests must pass');
  fs.writeFileSync(directory+'/previous-probe.sql',existing||'-- Function did not previously exist.\n',{mode:0o600});
 }
 await db.query('BEGIN');try{
  await db.query("SET LOCAL statement_timeout='2s';SET LOCAL lock_timeout='200ms';SET LOCAL work_mem='1MB';SET LOCAL jit=off");
  assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) held")).rows[0].held,'Schema maintenance is busy');
  if(mode!=='verify')await db.query(sql);
  const permissions=(await db.query("SELECT has_function_privilege('anon','public.veo_scheduler_work()','EXECUTE') anonymous,has_function_privilege('authenticated','public.veo_scheduler_work()','EXECUTE') authenticated,has_function_privilege('service_role','public.veo_scheduler_work()','EXECUTE') server")).rows[0];
  assert.deepEqual(permissions,{anonymous:false,authenticated:false,server:true});
  const started=performance.now(),work=(await db.query('SELECT public.veo_scheduler_work() value')).rows[0].value;
  report.probeMs=Math.round((performance.now()-started)*100)/100;
  assert.equal(work.version,1);assert.equal(Object.keys(work.ready).length,3);assert(Object.values(work.ready).every(v=>typeof v==='boolean'));
  report.ready=work.ready;report.permissions=permissions;
  report.executionMs=(await db.query('EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) SELECT public.veo_scheduler_work()')).rows[0]['QUERY PLAN'][0]['Execution Time'];
  await db.query(mode==='apply'?'COMMIT':'ROLLBACK');report.applied=mode==='apply';report.rolledBack=mode!=='apply';
 }catch(error){await db.query('ROLLBACK');throw error;}
 if(mode==='preflight')assert.equal((await db.query("SELECT pg_get_functiondef(oid) definition FROM pg_proc WHERE oid=to_regprocedure('public.veo_scheduler_work()')")).rows[0]?.definition||null,existing);
 report.passed=true;
}catch(error){report.error=error.message;report.code=error.code;process.exitCode=1;}
finally{await db.end().catch(()=>{});fs.writeFileSync(directory+'/'+mode+(report.passed?'':'-attempt')+'.json',JSON.stringify(report,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(report));}
