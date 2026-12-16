// Supervised maintenance only. Default to a rolled-back comparison on the paused restored project.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import pg from 'pg';
import {assertProjectCredentials, schemaMigrationPlan, digest} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT,restoredCatalogQuery,migrationInventory} from './lib/veo-restored-baseline.mjs';

const url=new URL(assertProjectCredentials(process.env,RESTORED_PROJECT).connectionString);
const db=new pg.Client({host:url.hostname,port:Number(url.port||5432),database:decodeURIComponent(url.pathname.slice(1)||'postgres'),
    user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),ssl:{rejectUnauthorized:true,servername:url.hostname},
    application_name:'veo_calendar_date_review',connectionTimeoutMillis:8000,query_timeout:17500});
const plan=schemaMigrationPlan();
const item=plan.find(m=>m.name==='202612150006_veo_calendar_inbound_date.sql');
const report={mode:process.argv[2]?'commit':'rehearsal',passed:false};
const one=async(sql,values)=>(await db.query(sql,values)).rows[0];
const state=()=>one(`SELECT pg_database_size(current_database())::int8 database_bytes,
    pg_relation_size('app_private.veo_calendar_compact_date') date_bytes,
    pg_relation_filenode('app_private.veo_calendar_messages_compact') heap,
    pg_relation_filenode('app_private.veo_calendar_compact_conversation') conversation,
    pg_relation_filenode('app_private.veo_calendar_messages_compact_pkey') identity_index,
    pg_get_indexdef('app_private.veo_calendar_compact_date'::regclass) LIKE '%WHERE (NOT outbound)' AS partial,
    NOT EXISTS(SELECT FROM pg_index WHERE indrelid='app_private.veo_calendar_messages_compact'::regclass
      AND NOT(indisvalid AND indisready AND indislive)) valid`);
const table='app_private.veo_calendar_messages_compact';
const queries={
    day:`SELECT count(*)::int n,count(*) FILTER(WHERE EXISTS(SELECT FROM ${table} r WHERE r.page_id=m.page_id
        AND r.client_psid=m.client_psid AND r.outbound AND r.occurred_at>=m.occurred_at
        AND r.occurred_at<date_trunc('day',m.occurred_at)+interval '1 day'))::int answered
        FROM ${table} m WHERE m.page_id=$1 AND NOT m.outbound AND m.occurred_at>=$2 AND m.occurred_at<$2::timestamptz+interval '1 day'`,
    week:`SELECT count(*)::int n,bit_xor(hashtextextended(encode(message_id,'hex'),0)) checksum
        FROM ${table} WHERE page_id=$1 AND NOT outbound AND occurred_at>=$2::timestamptz-interval '3 days'
        AND occurred_at<$2::timestamptz+interval '4 days'`,
    staff:`WITH customers AS MATERIALIZED (SELECT DISTINCT client_psid FROM ${table}
        WHERE page_id=$1 AND NOT outbound AND occurred_at>=$2 AND occurred_at<$2::timestamptz+interval '1 day'
        ORDER BY client_psid LIMIT 200)
        SELECT count(*)::int n,bit_xor(hashtextextended(encode(message_id,'hex'),0)) checksum
        FROM customers JOIN ${table} USING(client_psid) WHERE page_id=$1 AND outbound
        AND occurred_at>=$2 AND occurred_at<$2::timestamptz+interval '2 days'`,
    archive:`SELECT count(*)::int n,bit_xor(hashtextextended(encode(message_id,'hex'),0)) checksum
        FROM (SELECT message_id FROM ${table} WHERE page_id=$1 AND occurred_at<now()-interval '14 days'
          AND NOT manual_source ORDER BY occurred_at,message_id LIMIT 100) batch`
};
async function compare(params) {
    const checks={};
    for(const [name,sql] of Object.entries(queries)) {
        const args=name==='archive'?params.slice(0,1):params;
        const before=await one(sql,args);
        const start=performance.now();
        assert.deepEqual(await one(sql,args),before);
        checks[name]={n:before.n,ms:Math.round(performance.now()-start),digest:digest(JSON.stringify(before))};
        assert(before.n>0);
    }
    return checks;
}
let stage='verify-pause',transaction=false;
try {
    assert(process.argv.length===2 || (process.argv.length===3 && /^--commit=[a-f0-9]{64}$/.test(process.argv[2])));
    let metadata;
    try {metadata=execFileSync(process.execPath,['scripts/verify-veo-vercel.mjs'],{encoding:'utf8',timeout:30000,windowsHide:true});}
    catch(e){metadata=e.stdout;}
    assert.equal(JSON.parse(metadata).paused,true);
    stage='live-capacity';
    const metrics=JSON.parse(execFileSync(process.execPath,['scripts/veo-capacity-report.mjs'],{encoding:'utf8',timeout:35000,windowsHide:true}));
    const h=metrics.host;
    report.availableMemory=h.node_memory_MemAvailable_bytes;
    report.availableDisk=h.node_filesystem_avail_bytes;
    assert(report.availableMemory>=96*1048576 && report.availableDisk>600*1048576 && h.node_load1<1 && h.node_load5<1 &&
        Math.abs(Date.now()/1000-h.node_time_seconds)<90);
    stage='identity';
    await db.connect();
    await db.query('BEGIN');transaction=true;
    await db.query("SET LOCAL statement_timeout='12s'; SET LOCAL lock_timeout='500ms'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL timezone='Asia/Manila'; SET LOCAL work_mem='2MB'; SET LOCAL idle_in_transaction_session_timeout='30s'");
    const records=(await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations')).rows;
    const evidence=await one(restoredCatalogQuery);
    const inventory=migrationInventory(plan,records,RESTORED_PROJECT,evidence);
    assert(inventory.failures.includes(item.name)&&inventory.failures.every(n=>n===item.name||n==='202612150005_veo_history_reporting.sql'));
    stage='idle';
    const idle=await one(`SELECT NOT EXISTS(SELECT FROM cron.job WHERE active)
        AND NOT EXISTS(SELECT FROM public.veo_background_job_leases WHERE leased_until>now())
        AND NOT EXISTS(SELECT FROM app_private.veo_event_archive_control WHERE lease_until>now())
        AND NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE status IN ('running','queued'))
        AND NOT EXISTS(SELECT FROM pg_stat_progress_create_index)
        AND EXISTS(SELECT FROM app_private.veo_calendar_compact_control WHERE phase='retired')
        AND pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0)) ready`);
    assert(idle.ready);
    stage='baseline';
    report.before=await state();
    assert(report.before.valid&&!report.before.partial);
    const sample=await one(`SELECT page_id,date_trunc('day',occurred_at) AS sample_day FROM ${table}
        WHERE NOT outbound GROUP BY 1,2 ORDER BY count(*) DESC,1,2 LIMIT 1`);
    const params=[sample.page_id,sample.sample_day];
    const counts=()=>one(`SELECT count(*)::int total, count(*) FILTER(WHERE NOT outbound)::int inbound FROM ${table}`);
    report.counts=await counts();
    report.baseline=await compare(params);
    report.fingerprint=digest(JSON.stringify([item.sha256,report.before.heap,report.before.date_bytes,report.counts,
        Object.values(report.baseline).map(x=>x.digest)]));
    if(process.argv[2]) assert.equal(process.argv[2],'--commit='+report.fingerprint);
    stage='index';
    await db.query(item.sql);
    stage='validate';
    const changed=await state();
    assert(changed.valid&&changed.partial&&Number(changed.date_bytes)<Number(report.before.date_bytes)*0.5);
    for(const field of ['heap','conversation','identity_index'])assert.equal(changed[field],report.before[field]);
    report.proposedBytes=Number(changed.date_bytes);
    assert.deepEqual(await counts(),report.counts);
    report.tested=await compare(params);
    for (const [name,check] of Object.entries(report.tested)) {
        assert.equal(check.digest,report.baseline[name].digest);
        assert(check.ms<=(name==='archive'?1500:Math.max(200,2*report.baseline[name].ms)));
    }
    stage='receipt';
    await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
        [item.name,item.sha256,RESTORED_PROJECT]);
    stage='finish';
    await db.query(process.argv[2]?'COMMIT':'ROLLBACK');
    transaction=false;
    report.after=await state();
    assert(report.after.valid&&report.after.partial===Boolean(process.argv[2]));
    assert.equal(report.after.date_bytes,process.argv[2]?changed.date_bytes:report.before.date_bytes);
    report.passed=true;
} catch(e) {
    if(transaction)await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
