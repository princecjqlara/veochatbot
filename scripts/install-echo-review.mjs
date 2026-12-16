import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
const db=maintenanceClient(),item=schemaMigrationPlan().find(m=>m.name==='202612150013_veo_no_send_echo.sql');
db.on('error',()=>{process.exitCode=1;});
const one=async sql=>(await db.query(sql)).rows[0];
const report={passed:false,mode:process.argv[2]?'commit':'rehearsal'};
let stage='preflight';
try{
    assert(process.argv.length===2 || (process.argv.length===3 && /^--commit=[a-f0-9]{64}$/.test(process.argv[2])));
    await db.connect();
    await beginMaintenance(db,[item.name],report);
    stage='install';
    await db.query(item.sql);
    const sample=await one(`SELECT count(*)::int n,count(*) FILTER(WHERE can_finish)::int safe,
      encode(sha256(convert_to(string_agg(k||can_finish::text,chr(10) ORDER BY k),'UTF8')),'hex') checksum
      FROM app_private.veo_echo_review(NULL,500)`);
    assert(sample.n===500 && sample.safe>0);
    report.sample=sample;
    report.fingerprint=digest(JSON.stringify([item.sha256,sample]));
    if(process.argv[2])assert.equal(process.argv[2],'--commit='+report.fingerprint);
    assert((await one(`SELECT NOT EXISTS(SELECT FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
        AND has_function_privilege(oid,'app_private.veo_echo_review(text,integer)','EXECUTE')) ok`)).ok);
    stage='receipt';
    await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',[item.name,item.sha256,RESTORED_PROJECT]);
    await db.query(process.argv[2]?'COMMIT':'ROLLBACK');
    stage='postcheck';
    assert.equal((await one("SELECT to_regprocedure('app_private.veo_echo_review(text,integer)') IS NOT NULL installed")).installed,!!process.argv[2]);
    report.passed=true;
}catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
