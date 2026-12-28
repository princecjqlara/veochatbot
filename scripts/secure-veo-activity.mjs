// Scope is limited to two application tables, their lease RPCs and an inactive owner.
import assert from 'node:assert/strict';
import pg from 'pg';
import {maintenanceClient,storageJob} from './lib/veo-paused-maintenance.mjs';
import {schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT,restoredCatalogQuery,migrationInventory} from './lib/veo-restored-baseline.mjs';
import {candidateOptions} from './lib/veo-third-database.mjs';
import {THIRD_HISTORY_OWNER as owner,thirdHistoryProject} from '../src/lib/veo-shard-history.mjs';
const mode=process.argv[2]||'trial',out={mode,phase:'configuration'};
const core=maintenanceClient();
let remote;
const one=async(q,p)=>(await core.query(q,p)).rows[0];
try{
    assert(['trial','install','verify'].includes(mode)&&process.argv.length<=3);
    const plan=schemaMigrationPlan(),step=plan.find(x=>x.name==='202612160001_veo_private_activity_and_sync.sql');
    const register=!!process.env.VEO_SHARD_03_PROJECT_REF;
    if(mode!=='verify'){
        out.phase='pause';
        const hosted=await fetch('https://veoworkspace2.vercel.app/api/auth/providers',{redirect:'error',signal:AbortSignal.timeout(10000)});
        assert(hosted.status===503&&hosted.headers.get('x-vercel-error')==='DEPLOYMENT_PAUSED');
        if(register){
            out.phase='owner';
            thirdHistoryProject(process.env);
            remote=new pg.Client(candidateOptions(process.env));await remote.connect();
            await remote.query('BEGIN READ ONLY');
            assert((await remote.query(`SELECT (SELECT id FROM veo_messages.identity)=$1 AND
                NOT EXISTS(SELECT FROM veo_messages.history) AND NOT EXISTS(SELECT FROM veo_messages.inbox)
                AND NOT EXISTS(SELECT FROM veo_messages.customer_profiles) AND NOT EXISTS(SELECT FROM veo_messages.events)
                AND NOT has_schema_privilege('anon','veo_messages','USAGE') ok`,[owner])).rows[0].ok);
            await remote.query('ROLLBACK');
        }
    }
    out.phase='inventory';
    await core.connect();
    await core.query((mode==='verify'?'BEGIN READ ONLY':'BEGIN')+";SET LOCAL lock_timeout='500ms';SET LOCAL statement_timeout='10s';SET LOCAL idle_in_transaction_session_timeout='30s';SET LOCAL jit=off");
    if(mode!=='verify')assert((await one(`SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install'))
       AND pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0))
       AND NOT EXISTS(SELECT FROM cron.job WHERE active AND (${storageJob}) IS NOT TRUE)
       AND NOT EXISTS(SELECT FROM public.veo_background_job_leases WHERE leased_until>now())
       AND NOT EXISTS(SELECT FROM public.page_sync_leases WHERE expires_at>now())
       AND NOT EXISTS(SELECT FROM app_private.veo_event_archive_control WHERE lease_until>now())
       AND NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE status IN ('running','queued')) ok`)).ok);
    const receipts=(await core.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations')).rows;
    const installed=receipts.some(x=>x.filename===step.name);
    const inventory=migrationInventory(plan,receipts,RESTORED_PROJECT,await one(restoredCatalogQuery));
    assert.deepEqual(inventory.failures,installed?[]:[step.name]);
    if(mode==='verify')assert(installed);
    const counts=()=>one('SELECT (SELECT count(*)::int FROM public.page_activity_history) activity,(SELECT count(*)::int FROM public.page_sync_leases) leases');
    out.before=await counts();
    if(!installed){
        out.phase='migration';
        await core.query(step.sql);
        await core.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',[step.name,step.sha256,RESTORED_PROJECT]);
    }
    out.phase='permissions';
    const proof=await one(`SELECT (SELECT count(*)=2 AND bool_and(relrowsecurity AND
        NOT has_table_privilege('anon',oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT has_table_privilege('authenticated',oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT has_any_column_privilege('anon',oid,'SELECT,INSERT,UPDATE,REFERENCES')
        AND NOT has_any_column_privilege('authenticated',oid,'SELECT,INSERT,UPDATE,REFERENCES')
        AND has_table_privilege('service_role',oid,'SELECT') AND has_table_privilege('service_role',oid,'INSERT')
        AND has_table_privilege('service_role',oid,'UPDATE') AND has_table_privilege('service_role',oid,'DELETE'))
        FROM pg_class WHERE oid IN ('public.page_activity_history'::regclass,'public.page_sync_leases'::regclass)) tables_ok,
        (SELECT count(*)=2 AND bool_and(NOT has_function_privilege('anon',oid,'EXECUTE')
        AND NOT has_function_privilege('authenticated',oid,'EXECUTE') AND has_function_privilege('service_role',oid,'EXECUTE'))
        FROM pg_proc WHERE oid IN ('public.acquire_page_sync_lease(uuid,text,integer)'::regprocedure,
        'public.release_page_sync_lease(uuid,text)'::regprocedure)) functions_ok,
        (SELECT count(*)::int FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND NOT relrowsecurity) without_rls`);
    Object.assign(out,proof);assert(proof.tables_ok&&proof.functions_ok);
    assert.deepEqual(await counts(),out.before);
    await core.query('SAVEPOINT svc;SET LOCAL ROLE service_role');
    assert.deepEqual(await counts(),out.before);
    await core.query('ROLLBACK TO svc');
    if(register){
        out.phase='inactive-registration';
        if(mode!=='verify')await core.query('INSERT INTO veo_routing.destinations(id,accepting) VALUES ($1,false) ON CONFLICT(id) DO NOTHING',[owner]);
        out.inactive=(await one(`SELECT EXISTS(SELECT FROM veo_routing.destinations WHERE id=$1 AND NOT accepting)
            AND NOT EXISTS(SELECT FROM veo_routing.pool WHERE owner_id=$1)
            AND NOT EXISTS(SELECT FROM veo_routing.buckets WHERE owner_id=$1)
            AND NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes) ok`,[owner])).ok;
        assert(out.inactive);
    }
    await core.query(mode==='install'?'COMMIT':'ROLLBACK');
    out.phase='complete';out.committed=mode==='install';
}catch(e){out.error=e.code||e.name;process.exitCode=1;}
finally{await Promise.allSettled([core.end(),remote?.end()]);console.log(JSON.stringify(out));}
