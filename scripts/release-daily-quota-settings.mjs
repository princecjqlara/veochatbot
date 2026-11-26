import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import pg from 'pg';
import {assertProjectCredentials,VEO_RECOVERY_PROJECT,schemaMigrationPlan,migrationFingerprintMatches} from './lib/database-migration-safety.mjs';
createRequire(import.meta.url)('@next/env').loadEnvConfig(process.cwd());
const apply=process.argv.includes('--apply');
const migrations=schemaMigrationPlan().filter(m=>m.name==='202611270001_veo_daily_quota_settings.sql');assert.equal(migrations.length,1);
assertProjectCredentials(process.env,VEO_RECOVERY_PROJECT);
const db=new pg.Client({connectionString:process.env.DATABASE_POOLER_URL_6543,connectionTimeoutMillis:15000,query_timeout:45000});db.on('error',()=>{});
try {
 await db.connect();await db.query('BEGIN');await db.query("SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='30s'");
 const invariant=async()=>(await db.query('SELECT (SELECT count(*) FROM veo_payments) payments,(SELECT count(*) FROM veo_orders) orders,(SELECT count(*) FROM veo_deal_reviews) reviews,(SELECT count(*) FROM veo_salary_days) salary_days,(SELECT count(*) FROM veo_salary_adjustments) adjustments,(SELECT count(*) FROM veo_daily_targets) targets')).rows[0];
 const before=await invariant();
 for(const m of migrations){
  const existing=(await db.query('SELECT * FROM app_private.veobot_project_migrations WHERE filename=$1',[m.name])).rows[0];
  if(existing){assert(migrationFingerprintMatches(existing,m,VEO_RECOVERY_PROJECT));continue;}
  await db.query(m.sql);await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',[m.name,m.sha256,VEO_RECOVERY_PROJECT]);
 }
 assert.deepEqual(await invariant(),before);
 for(const sig of ['veo_daily_settings_context(uuid,uuid,date)','veo_save_daily_settings(uuid,uuid,date,integer,integer,text,integer,uuid)']) assert.equal((await db.query("SELECT has_function_privilege('authenticated',$1,'EXECUTE') exposed",[sig])).rows[0].exposed,false);
 assert.equal((await db.query("SELECT has_table_privilege('authenticated','veo_daily_settings','SELECT') exposed")).rows[0].exposed,false);
 await db.query(apply?'COMMIT':'ROLLBACK');console.log(JSON.stringify({applied:apply,passed:true,migrations:migrations.map(m=>m.name),businessAndPayrollRecordsPreserved:true}));
}catch(e){await db.query('ROLLBACK').catch(()=>{});console.error(e.message);process.exitCode=1;}finally{await db.end();}
