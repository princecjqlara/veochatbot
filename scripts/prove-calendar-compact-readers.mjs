// Compare actual live report results with temporary patched reader functions.
// The private probes and any report snapshot writes are rolled back together.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {parseEnv} from 'node:util';
import pg from 'pg';
import {assertProjectCredentials,digest} from './lib/database-migration-safety.mjs';
import {archiveCapacityAvailable} from './lib/event-archive-local.mjs';
import {patchCalendarReader} from './lib/calendar-compaction.mjs';
const directory='.vercel/calendar-compaction',env=parseEnv(fs.readFileSync('.env.local','utf8'));
const db=new pg.Client({connectionString:assertProjectCredentials(env,'mjuluaqrvbnycisnarzi').connectionString,ssl:{rejectUnauthorized:false},connectionTimeoutMillis:8000,query_timeout:12000});db.on('error',()=>{});
const report={at:new Date().toISOString(),production_records_changed:0,temporary_functions_rolled_back:false,checks:[]};
function stable(value){
 if(Array.isArray(value))return value.map(stable);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([key])=>key!=='as_of').map(([key,v])=>{
  // This SQL aggregate has no ORDER BY, and the app keys these records by day.
  // Compare those daily values as a collection; preserve every ordered array.
  if(key==='messages'&&Array.isArray(v)&&v.every(row=>typeof row?.day==='string'))v=[...v].sort((a,b)=>a.day.localeCompare(b.day));
  return[key,stable(v)];
 }));
 return value;
}
try{
 await db.connect();await db.query("SET statement_timeout='8s';SET lock_timeout='500ms';SET timezone='UTC';SET datestyle='ISO,YMD';SET work_mem='2MB';SET jit=off;SET max_parallel_workers_per_gather=0");
 const state=(await db.query('SELECT phase,verified_at FROM app_private.veo_calendar_compact_control')).rows[0];
 assert(state.phase==='ready'&&state.verified_at,'Complete both data reconciliations first');
 const health=(await db.query('SELECT veo_storage_status() h')).rows[0].h;
 assert(archiveCapacityAvailable(health),'DEFER: healthy report headroom required');
 const owner=(await db.query("SELECT user_id,tenant_id FROM veo_accounts WHERE active AND role='owner' LIMIT 1")).rows[0];assert(owner);
 const choice=(await db.query("SELECT c.user_id,c.page_id FROM veo_client_claims c JOIN veo_accounts a ON a.user_id=c.user_id AND a.active WHERE a.tenant_id=$1 ORDER BY c.claimed_at DESC LIMIT 1",[owner.tenant_id])).rows[0];
 assert(choice,'An attributed employee/Page report sample is required');
 report.used_existing_attributed_worker=true;
 const sources=(await db.query("SELECT signature,definition FROM app_private.veo_calendar_compact_functions WHERE signature LIKE 'veo_calendar_inputs(%' OR signature LIKE 'veo_employee_profile_before_performance(%' ORDER BY signature")).rows;
 await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
 for(const source of sources){
  const calendar=source.signature.startsWith('veo_calendar_inputs('),original=calendar?'veo_calendar_inputs':'veo_employee_profile_before_performance';
  const probe=calendar?'veo_calendar_compact_input_probe':'veo_calendar_compact_profile_probe';
  const patched=patchCalendarReader(source.definition).replace('CREATE OR REPLACE FUNCTION public.'+original+'(','CREATE FUNCTION pg_temp.'+probe+'(');
  assert(patched.includes('CREATE FUNCTION pg_temp.'+probe+'('),'Temporary report integration changed');
  await db.query(patched);
  await db.query('REVOKE ALL ON FUNCTION '+source.signature.replace(original,'pg_temp.'+probe)+' FROM PUBLIC,anon,authenticated,service_role');
  const parameters=calendar?[owner.user_id,'2026-12-01','2026-12-02','2026-12-01',choice.page_id]
   :[owner.user_id,choice.user_id,'2026-12-01','2026-12-02',choice.page_id];
  const placeholders=parameters.map((_,i)=>'$'+(i+1)).join(',');
  const start=performance.now(),before=(await db.query('SELECT public.'+original+'('+placeholders+') value',parameters)).rows[0].value;
  const sourceMs=performance.now()-start,afterStart=performance.now(),after=(await db.query('SELECT pg_temp.'+probe+'('+placeholders+') value',parameters)).rows[0].value;
  const candidateMs=performance.now()-afterStart;
  assert.equal(digest(JSON.stringify(stable(after))),digest(JSON.stringify(stable(before))),'A real calendar/employee report changed');
  report.checks.push({reader:original,all_stable_fields_identical:true,source_ms:+sourceMs.toFixed(2),candidate_ms:+candidateMs.toFixed(2),
   unordered_message_day_order_normalized:true,result_sha256:digest(JSON.stringify(stable(before)))});
 }
 await db.query('ROLLBACK');report.temporary_functions_rolled_back=true;report.passed=true;
}catch(error){report.passed=false;report.error=error.message;report.code=error.code;process.exitCode=1;}
finally{
 await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});report.finished_at=new Date().toISOString();
 fs.writeFileSync(directory+'/reader-proof'+(report.passed?'':'-attempt')+'.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
