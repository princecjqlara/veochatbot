// Only check the schema on a paused, verified target. Always roll back.
// No backfill, storage reads, queue claims, worker runs or deployments.
import pg from 'pg';
import assert from 'node:assert/strict';
import {schemaMigrationPlan,assertProjectCredentials} from './lib/database-migration-safety.mjs';
import {migrationInventory,RESTORED_PROJECT,restoredCatalogQuery} from './lib/veo-restored-baseline.mjs';

const uri=new URL(assertProjectCredentials(process.env,RESTORED_PROJECT).connectionString);
const db=new pg.Client({host:uri.hostname,port:Number(uri.port||5432),user:decodeURIComponent(uri.username),
    password:decodeURIComponent(uri.password),database:decodeURIComponent(uri.pathname.slice(1)||'postgres'),
    ssl:{rejectUnauthorized:true,servername:uri.hostname},connectionTimeoutMillis:8000,query_timeout:13000,
    application_name:'veo_reporting_rollback'});
const plan=schemaMigrationPlan();
const migration=plan.find(m=>m.name==='202612150005_veo_history_reporting.sql');
const inventory=async()=>migrationInventory(plan,(await db.query(
    'SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations')).rows,RESTORED_PROJECT,
    (await db.query(restoredCatalogQuery)).rows[0]);
const status=async()=> (await db.query(`SELECT
    to_regclass('app_private.veo_history_reports') IS NOT NULL AS installed,
    to_regprocedure('public.veo_export_history(uuid,uuid)') IS NOT NULL AS reader,
    (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='committed') committed,
    NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE status IN ('queued','running'))
      AND NOT EXISTS(SELECT FROM cron.job WHERE active)
      AND NOT EXISTS(SELECT FROM public.veo_background_job_leases WHERE leased_until>now())
      AND NOT EXISTS(SELECT FROM app_private.veo_event_archive_control WHERE lease_until>now()) AS idle`)).rows[0];
const report={passed:false};
let stage='connect';
try {
    assert(process.argv.length===2&&migration&&!/^\s*(COMMIT|ROLLBACK|END TRANSACTION)\s*;/im.test(migration.sql));
    await db.connect();
    await db.query("BEGIN; SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='8s'; SET LOCAL idle_in_transaction_session_timeout='15s'; SET LOCAL jit=off");
    stage='preflight';
    const before=await status();
    assert(!before.installed&&!before.reader&&before.idle);
    assert.deepEqual((await inventory()).failures,[migration.name]);
    assert((await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0)) AS acquired")).rows[0].acquired);
    stage='migration';
    await db.query(migration.sql);
    await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
        [migration.name,migration.sha256,RESTORED_PROJECT]);
    stage='compare';
    assert.deepEqual((await inventory()).failures,[]);
    report.rehearsal=await status();
    assert(report.rehearsal.installed&&report.rehearsal.reader);
    const coverage=(await db.query(`SELECT count(*)::int pending,
        count(*) FILTER(WHERE app_private.veo_history_ready(page_id))::int ready_early
        FROM app_private.veo_event_archives a LEFT JOIN app_private.veo_history_reports h USING(archive_number)
        WHERE a.state='committed' AND h.archive_number IS NULL`)).rows[0];
    report.coverage=coverage;
    assert(coverage.pending===before.committed&&coverage.ready_early===0);
    stage='rollback';
    await db.query('ROLLBACK');
    report.after=await status();
    assert.deepEqual(report.after,before);
    assert.deepEqual((await inventory()).failures,[migration.name]);
    report.passed=true;
} catch(e) {
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED'};
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
