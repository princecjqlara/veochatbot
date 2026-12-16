// Supervised installation helper. Default mode only verifies the next pair.
// An explicit, matching fingerprint permits a single projection. Never moves
// inbox rows, creates objects, replays webhooks, or touches calendar data.
import {createClient} from '@supabase/supabase-js';
import pg from 'pg';
import assert from 'node:assert/strict';
import {assertProjectCredentials,digest,schemaMigrationPlan,migrationFingerprintMatches} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
import {archiveSnapshot,verifyArchivePair} from './lib/veo-verified-pair.mjs';

const env=process.env;
const uri=new URL(assertProjectCredentials(env,RESTORED_PROJECT).connectionString);
const db=new pg.Client({
    host:uri.hostname,port:Number(uri.port||5432),user:decodeURIComponent(uri.username),
    password:decodeURIComponent(uri.password),database:decodeURIComponent(uri.pathname.slice(1)||'postgres'),
    ssl:{rejectUnauthorized:true,servername:uri.hostname},application_name:'veo_history_projection',
    connectionTimeoutMillis:8000,statement_timeout:10000,query_timeout:15000
});
const api=createClient('https://'+RESTORED_PROJECT+'.supabase.co',env.SUPABASE_SERVICE_ROLE_KEY,{
    auth:{persistSession:false,autoRefreshToken:false},
    global:{fetch:(url,opts)=>fetch(url,{...opts,redirect:'error',signal:AbortSignal.timeout(12000)})}
});
const report={applied:false,downloads:0,bytes:0,replacedVersionPairs:0};
let stage='preflight',inTransaction=false;
try {
    assert(process.argv.length===2 || (process.argv.length===3 && /^--apply=[a-f0-9]{64}$/.test(process.argv[2])));
    await db.connect();
    const migration=schemaMigrationPlan().find(item=>item.name.startsWith('202612150005_'));
    const receipt=(await db.query('SELECT * FROM app_private.veobot_project_migrations WHERE filename=$1',[migration.name])).rows[0];
    assert(migrationFingerprintMatches(receipt,migration,RESTORED_PROJECT));
    const pending=async()=> (await db.query(`SELECT a.archive_number FROM app_private.veo_event_archives a
        LEFT JOIN app_private.veo_history_reports h USING(archive_number)
        WHERE a.state='committed' AND h.archive_number IS NULL ORDER BY a.archive_number DESC`)).rows;
    const todo=await pending();
    report.remaining=todo.length;
    if(todo.length){
        stage='verify-pair';
        const number=todo[0].archive_number;
        const get=async()=> (await archiveSnapshot(db,number-1,number))[0];
        const m=await get();
        const lines=await verifyArchivePair(api,m,report);
        report.archive=number;
        report.fingerprint=digest(JSON.stringify(m));
        if(process.argv[2]) {
            stage='verify-preconditions';
            assert.equal(process.argv[2],'--apply='+report.fingerprint);
            await db.query('BEGIN');
            inTransaction=true;
            await db.query("SET LOCAL lock_timeout='500ms'");
            await db.query('SELECT app_private.veo_archive_capacity()');
            const safe=(await db.query(`SELECT (public.veo_storage_status()->>'optional_work_paused')::boolean IS FALSE
              AND NOT EXISTS(SELECT FROM public.conversation_export_jobs
              WHERE page_id=$1 AND status IN ('queued','running')) AND NOT EXISTS(SELECT FROM
              app_private.veo_event_archive_control WHERE lease_until>clock_timestamp()) AS ready`,[m.page_id])).rows[0];
            assert(safe.ready && (await pending())[0]?.archive_number===number);
            assert.equal(digest(JSON.stringify(await get())),report.fingerprint);
            stage='project';
            report.events=(await db.query('SELECT app_private.veo_project_history($1,$2) n',[number,lines])).rows[0].n;
            assert.equal((await pending()).length,todo.length-1);
            await db.query('COMMIT');
            report.applied=true;
            report.remaining--;
        }
    }
} catch(error) {
    if(inTransaction) await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:error.code||'FAILED'};
    process.exitCode=1;
} finally {
    await db.end();
    console.log(JSON.stringify(report,null,2));
}
