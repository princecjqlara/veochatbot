// Supervised maintenance only. Default to a rolled-back comparison on the paused restored project.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import pg from 'pg';
import {assertProjectCredentials, schemaMigrationPlan} from './database-migration-safety.mjs';
import {RESTORED_PROJECT,restoredCatalogQuery,migrationInventory} from './veo-restored-baseline.mjs';

// Only this exact local sampler can coexist with paused maintenance. A
// renamed job, different owner, altered procedure or schedule still blocks.
export const storageJob=`jobname='veo-storage-protection' AND schedule='*/5 * * * *'
    AND command='SELECT public.veo_storage_maintenance();' AND username=current_user AND database=current_database()
    AND (SELECT encode(sha256(convert_to(replace(prosrc,chr(13),''),'UTF8')),'hex')
        FROM pg_proc WHERE oid='public.veo_storage_maintenance()'::regprocedure)
       ='30922c2b35a12f23e981463d8d427b7c1d7e44cb0ffb1bf872f9f8a4528387a1'`;

export function maintenanceClient(){
    const url=new URL(assertProjectCredentials(process.env,RESTORED_PROJECT).connectionString);
    return new pg.Client({host:url.hostname,port:Number(url.port||5432),database:decodeURIComponent(url.pathname.slice(1)||'postgres'),
    user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),ssl:{rejectUnauthorized:true,servername:url.hostname},
    application_name:'veo_key_maintenance',connectionTimeoutMillis:8000,query_timeout:65000});
}
export async function beginMaintenance(db,expected,report,{repeatableRead=false,calendarTransfer=false}={}){
    const plan=schemaMigrationPlan();
    const one=async sql=>(await db.query(sql)).rows[0];

    let h;
    if(calendarTransfer){
        // Recheck both hosts and deployment on every batch without launching
        // a new Node process and rerunning unrelated storage scans each time.
        const {verifyDeployment}=await import('../verify-veo-vercel.mjs');
        const {historyHost,checkHost}=await import('./veo-history-capacity.mjs');
        const [state,primary,secondary]=await Promise.all([verifyDeployment(),historyHost(false),historyHost(true)]);
        assert.equal(state.paused,true);
        report.check='live-capacity';
        assert(checkHost(primary)&&checkHost(secondary));
        h=primary;
    }else{
        let metadata;
        try {metadata=execFileSync(process.execPath,['scripts/verify-veo-vercel.mjs'],{encoding:'utf8',timeout:30000,windowsHide:true});}
        catch(e){metadata=e.stdout;}
        assert.equal(JSON.parse(metadata).paused,true);
        report.check='live-capacity';
        const metrics=JSON.parse(execFileSync(process.execPath,['scripts/veo-capacity-report.mjs'],{encoding:'utf8',timeout:35000,windowsHide:true}));
        h=metrics.host;
    }
    report.availableMemory=h.node_memory_MemAvailable_bytes;
    report.availableDisk=h.node_filesystem_avail_bytes;
    assert(report.availableMemory>=120*1048576 && report.availableDisk>750*1048576 && h.node_load1<1 && h.node_load5<1 &&
        Math.abs(Date.now()/1000-h.node_time_seconds)<90);
    report.check='identity';
    await db.query(repeatableRead?'BEGIN ISOLATION LEVEL REPEATABLE READ':'BEGIN');
    await db.query("SET LOCAL statement_timeout='12s'; SET LOCAL lock_timeout='500ms'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL timezone='Asia/Manila'; SET LOCAL work_mem='2MB'; SET LOCAL idle_in_transaction_session_timeout='30s'");
    const records=(await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations')).rows;
    const evidence=await one(restoredCatalogQuery);
    const inventory=migrationInventory(plan,records,RESTORED_PROJECT,evidence);
    assert.deepEqual(inventory.failures.filter(n=>n!=='202612150005_veo_history_reporting.sql'),expected);
    report.check='idle';
    const idle=await one(`SELECT NOT EXISTS(SELECT FROM cron.job WHERE active AND (${storageJob}) IS NOT TRUE)
        AND NOT EXISTS(SELECT FROM public.veo_background_job_leases WHERE leased_until>now())
        AND NOT EXISTS(SELECT FROM app_private.veo_event_archive_control WHERE lease_until>now())
        AND NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE status IN ('running','queued'))
        AND NOT EXISTS(SELECT FROM pg_stat_progress_create_index)
        AND pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install'))
        AND EXISTS(SELECT FROM app_private.veo_calendar_compact_control WHERE phase='retired')
        AND pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0)) ready`);
    assert(idle.ready);

    delete report.check;
}
