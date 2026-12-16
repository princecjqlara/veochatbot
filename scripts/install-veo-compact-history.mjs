// Supervised rollout on the paused restored project. Never run in cron.
// Requires a full paired restore and a separate matching rollback rehearsal.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
import {archiveSnapshot} from './lib/veo-verified-pair.mjs';
import {verifySources} from './lib/veo-inbox-compaction.mjs';

const item=schemaMigrationPlan().find(m=>m.name==='202612150014_veo_compact_history_reports.sql');
const db=maintenanceClient(),token=process.argv[2];
db.on('error',()=>{process.exitCode=1;});
const report={passed:false,mode:token?'commit':'rollback',at:new Date().toISOString()};
let stage='restore-proof';
const one=async sql=>(await db.query(sql)).rows[0];
function evidence(name){
    const raw=readFileSync('../../.report-work/'+name+'.json');
    return JSON.parse(raw.toString(raw.readUInt16LE(0)===0xfeff?'utf16le':'utf8').replace(/^\uFEFF/,''));
}
const options="SET LOCAL statement_timeout='25s'; SET LOCAL jit=off; SET LOCAL timezone='UTC'; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL maintenance_work_mem='4MB'; SET LOCAL max_parallel_maintenance_workers=0";
async function summary(compact){
    const events=compact?'app_private.veo_history_expand(h.archive_number,h.events,h.report_hash)':'h.events';
    const state=await one(`WITH originals AS MATERIALIZED (
        SELECT h.archive_number,h.senders,${events} events FROM app_private.veo_history_reports h
    ), pages AS (SELECT DISTINCT page_id FROM app_private.veo_event_archives WHERE state='committed'),
    visible AS MATERIALIZED (SELECT p.page_id,r.* FROM pages p
        CROSS JOIN LATERAL app_private.veo_report_history(p.page_id,'infinity') r)
    SELECT pg_database_size(current_database())::int AS database,
        pg_total_relation_size('app_private.veo_history_reports')::int AS bytes,
        pg_relation_filenode('public.veo_event_inbox') AS inbox,
        (SELECT count(*)::int FROM public.veo_event_inbox WHERE status<>'done') AS pending,
        (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='staged') AS staged,
        (SELECT count(*)::int FROM visible) AS visible,
        (SELECT encode(sha256(convert_to(string_agg(to_jsonb(v)::text,chr(10) ORDER BY page_id,event_key),'UTF8')),'hex')
             FROM visible v) AS reader,
        count(*)::int AS reports,sum(jsonb_array_length(events))::int AS events,
        encode(sha256(convert_to(string_agg(to_jsonb(o)::text,chr(10) ORDER BY archive_number),'UTF8')),'hex') AS fields
        FROM originals o`);
    assert(state.inbox===23493 && state.pending===2082 && !state.staged && state.reports===172 &&
        state.events===1130 && state.visible===1130 && state.reader && state.fields);
    if(compact){
        const privacy=await one(`SELECT count(*)=4 AND bool_and(
          NOT has_function_privilege('anon',oid,'EXECUTE') AND NOT has_function_privilege('authenticated',oid,'EXECUTE')
          AND NOT has_function_privilege('service_role',oid,'EXECUTE')) ok
          FROM pg_proc WHERE pronamespace='app_private'::regnamespace AND proname IN
          ('veo_history_ids','veo_history_mid','veo_history_pack','veo_history_expand')`);
        assert(privacy.ok);
        await verifySources(db);
        state.reused=(await one(`SELECT count(*)::int n FROM app_private.veo_history_reports h
          CROSS JOIN LATERAL jsonb_array_elements(h.events) e WHERE e ? 'slot' AND report_hash IS NOT NULL`)).n;
        assert.equal(state.reused,state.events);
    }
    return state;
}

try{
    assert(process.argv.length===2 || (process.argv.length===3 && /^--commit=[a-f0-9]{64}$/.test(token)));
    const proof=evidence('veo-history-restore-172');
    assert(proof.verified && proof.after===0 && proof.manifests===172 && proof.records===24660 &&
        proof.downloads===344 && proof.local.differences===0 && proof.local.events===1130);
    stage='preflight';
    await db.connect();
    await beginMaintenance(db,[item.name],report);
    await db.query(options);
    await db.query(`LOCK TABLE app_private.veo_event_archives,app_private.veo_event_archive_keys,
        app_private.veo_history_reports,public.conversation_export_jobs IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    stage='snapshot';
    assert.equal(digest(JSON.stringify(await archiveSnapshot(db))),proof.snapshot);
    const before=report.before=await summary(false);
    report.fingerprint=digest(JSON.stringify([item.sha256,proof.snapshot,before.fields,before.reader,before.bytes]));
    if(token){
        const trial=evidence('install-veo-compact-history-trial');
        assert(trial.passed && trial.mode==='rollback' && trial.fingerprint===report.fingerprint);
        assert.equal(token,'--commit='+report.fingerprint);
    }
    stage='migration';
    await db.query('CREATE TEMP TABLE prior_reports ON COMMIT DROP AS TABLE app_private.veo_history_reports');
    await db.query(item.sql);
    stage='pack';
    // One transactional table rewrite. Both expressions use the original
    // row. UPDATE followed by CLUSTER retains the transaction's old tuples.
    await db.query(`ALTER TABLE app_private.veo_history_reports
        ALTER COLUMN events TYPE jsonb USING app_private.veo_history_pack(archive_number,events),
        ALTER COLUMN report_hash TYPE bytea USING CASE WHEN events<>'[]'::jsonb
            THEN sha256(convert_to(events::text,'UTF8')) END`);
    stage='compare';
    assert((await one(`SELECT count(*)=172 AND bool_and(h.senders=o.senders AND
        app_private.veo_history_expand(h.archive_number,h.events,h.report_hash)=o.events) ok
        FROM app_private.veo_history_reports h JOIN pg_temp.prior_reports o USING(archive_number)`)).ok);
    stage='verify';
    const trial=report.trial=await summary(true);
    assert.equal(trial.fields,before.fields);
    assert.equal(trial.reader,before.reader);
    assert(trial.bytes<before.bytes);
    assert.equal(digest(JSON.stringify(await archiveSnapshot(db))),proof.snapshot);
    stage='receipt';
    await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
        [item.name,item.sha256,RESTORED_PROJECT]);
    await db.query(token?'COMMIT':'ROLLBACK');
    stage='postcheck';
    await db.query('BEGIN READ ONLY;'+options);
    const after=report.after=await summary(!!token);
    assert.equal(after.bytes,(token?trial:before).bytes);
    assert.equal(after.fields,before.fields);
    assert.equal(after.reader,before.reader);
    assert.equal(digest(JSON.stringify(await archiveSnapshot(db))),proof.snapshot);
    assert.equal((await db.query('SELECT FROM app_private.veobot_project_migrations WHERE filename=$1 AND sha256=$2',
        [item.name,item.sha256])).rowCount,token?1:0);
    await db.query('ROLLBACK');
    report.passed=true;
}catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
