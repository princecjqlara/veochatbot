import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { ROOT,repo,runtime,client,assertCluster,assertDatabase,digest,writeJson } from './runtime-common.mjs';

// The hosted source is deliberately inaccessible from this tool.
const c=await runtime();assert.equal(c.phase,'migration','Only the isolated migration database may be changed');
const db=client(c),file='supabase/migrations/202612030003_veo_salary_daily_seed.sql';
const sql=(await fs.readFile(path.join(repo,file),'utf8')).replace(/\r\n?/g,'\n').replace(/^[ \t]*(?:BEGIN|COMMIT);[ \t]*$/gm,'');
const report={at:new Date().toISOString(),instance:c.instance,passed:false,localDatabase:c.database,
    hostedDatabaseAccess:false,customerMessagesSent:0,productionSwitched:false,migrations:[]};
try{
 await db.connect();await assertCluster(db,c);await assertDatabase(db,c);
 const before=(await db.query("SELECT oid,proacl,prosecdef,proconfig,pg_get_functiondef(oid) definition FROM pg_proc WHERE oid='public.veo_maintenance()'::regprocedure")).rows[0];
 const directory=path.join(ROOT,'backups','efficiency-'+report.at.replace(/\D/g,''));await fs.mkdir(directory,{recursive:true});
 await fs.writeFile(path.join(directory,'veo_maintenance-before.sql'),before.definition,{mode:0o600});
 for(const commit of [false,true]){
  await db.query('BEGIN');try{
   await db.query(sql);
   const after=(await db.query("SELECT oid,proacl,prosecdef,proconfig FROM pg_proc WHERE oid='public.veo_maintenance()'::regprocedure")).rows[0];
   const {definition,...authority}=before;assert.deepEqual(after,authority,'Maintenance authority changed');
   assert((await db.query("SELECT strpos(prosrc,'app_private.veo_salary_seed_state')>0 patched FROM pg_proc WHERE oid='public.veo_maintenance()'::regprocedure")).rows[0].patched);
   await db.query(commit?'COMMIT':'ROLLBACK');
  }catch(error){await db.query('ROLLBACK');throw error;}
 }
 report.migrations.push({file,sha256:digest(sql),preflightRollback:true,applied:true,functionAuthorityPreserved:true});
 report.rollbackDirectory=directory;report.passed=true;
}catch(error){report.error=error.message;report.code=error.code;process.exitCode=1;}
finally{await db.end().catch(()=>{});await writeJson(path.join(ROOT,'evidence/efficiency-migrations.json'),report);}
console.log(JSON.stringify(report));
