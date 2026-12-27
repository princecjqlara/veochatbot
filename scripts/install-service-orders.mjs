// Additive objects on the restored Core. No test contacts or ledger inserts.
import assert from 'node:assert/strict';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT,restoredCatalogQuery,migrationInventory} from './lib/veo-restored-baseline.mjs';

const db=maintenanceClient();
const one=async(q,p)=>(await db.query(q,p)).rows[0];
const out={mode:process.argv[2]||'trial',phase:'inventory'};
try {
    const plan=schemaMigrationPlan(), step=plan.find(m=>m.name==='202612270001_veo_service_orders.sql');
    assert(step&&['trial','apply','verify'].includes(out.mode));
    await db.connect();
    await db.query((out.mode==='verify'?'BEGIN READ ONLY':'BEGIN')+"; SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='8s'; SET LOCAL jit=off");
    assert((await one("SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install')) ok")).ok);
    const records=(await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations')).rows;
    const installed=records.some(r=>r.filename===step.name);
    const inventory=migrationInventory(plan,records,RESTORED_PROJECT,await one(restoredCatalogQuery));
    out.failures=inventory.failures;
    assert.deepEqual(inventory.failures,installed?[]:[step.name]);
    if(!installed){
        assert(out.mode!=='verify');
        const {s}=await one('SELECT public.veo_storage_status() s');
        assert(s.metrics_fresh&&s.resource_metrics_fresh&&s.maintenance_healthy&&!s.resource_pressure&&s.disk_available_bytes>850000000);
        out.phase='schema';
        await db.query(step.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',[step.name,step.sha256,RESTORED_PROJECT]);
    }
    out.phase='permissions';
    const {ok}=await one(`SELECT (SELECT relrowsecurity FROM pg_class WHERE oid='public.veo_service_terms'::regclass)
       AND NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated']) role_name
         WHERE has_table_privilege(role_name,'public.veo_service_terms','SELECT,INSERT,UPDATE,DELETE')
          OR has_function_privilege(role_name,'public.veo_issue_service_order(uuid,jsonb)','EXECUTE'))
       AND has_function_privilege('service_role','public.veo_issue_service_order(uuid,jsonb)','EXECUTE')
       AND has_table_privilege('service_role','public.veo_service_terms','SELECT')
       AND NOT has_table_privilege('service_role','public.veo_service_terms','INSERT,UPDATE,DELETE') ok`);
    assert(ok);
    await db.query("SAVEPOINT denied;SET LOCAL ROLE service_role");
    await assert.rejects(db.query(`SELECT public.veo_issue_service_order(gen_random_uuid(),jsonb_build_object(
        'request_id',gen_random_uuid(),'contact_id',gen_random_uuid(),'seller_id',gen_random_uuid()))`),e=>e.code==='42501');
    await db.query('ROLLBACK TO denied');
    await db.query(out.mode==='apply'?'COMMIT':'ROLLBACK');
    out.phase='checked';out.installed=installed||out.mode==='apply';
    delete out.failures;
}catch(e){
    out.error=e.code||e.name;out.line=e.stack?.match(/install-service-orders.mjs:(\d+)/)?.[1];process.exitCode=1;
}finally{await db.end();console.log(JSON.stringify(out));}
