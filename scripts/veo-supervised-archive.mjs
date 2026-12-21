import {maintenanceClient,beginMaintenance} from './lib/veo-paused-maintenance.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
import {sampleArchiveHost,requireArchiveCapacity} from './lib/veo-archive-maintenance.mjs';
import {createLocalArchiveClient} from './lib/event-archive-local.mjs';
import {runEventArchive} from '../src/lib/veo-event-archive-worker.mjs';
import {archiveSnapshot,verifyArchivePair} from './lib/veo-verified-pair.mjs';
import {saveRecovery,readRecovery,checkRecoveryProtection} from './lib/veo-local-recovery.mjs';
import assert from 'node:assert/strict';
import {createClient} from '@supabase/supabase-js';
const db=maintenanceClient(),report={passed:false,started:new Date().toISOString(),downloads:0,bytes:0,replacedVersionPairs:0};
const api=createClient('https://'+RESTORED_PROJECT+'.supabase.co',process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false},
global:{fetch:(url,options)=>fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(8500)})}});
const one=async sql=>(await db.query(sql)).rows[0];
const state=()=>one(`SELECT pg_database_size(current_database())::int db_bytes,pg_total_relation_size('public.veo_event_inbox')::int inbox,
   (SELECT count(*)::int FROM public.veo_event_inbox) live,
   (SELECT count(*)::int FROM public.veo_event_inbox WHERE status<>'done') queued,
   (SELECT count(*)::int FROM public.veo_event_inbox WHERE status<>'done' AND last_error IS NOT NULL) errors,
   (SELECT encode(sha256(convert_to(string_agg(md5(to_jsonb(i)::text),'' ORDER BY event_key),'UTF8')),'hex')
     FROM public.veo_event_inbox i WHERE status<>'done') pending_digest,
   (SELECT count(*)::int FROM app_private.veo_event_archive_keys) keys,
   (SELECT count(*)::int FROM veo_routing.offloaded) pilot,
   (SELECT coalesce(sum(rows_verified),0)::int FROM veo_routing.history) pilot_directory,
   (SELECT count(*)::int FROM app_private.veo_calendar_messages_compact WHERE history_number IS NOT NULL) linked,
   (SELECT coalesce(sum(rows_verified),0)::int FROM veo_routing.calendar_batches) linked_directory,
   (SELECT count(*)::int FROM app_private.veo_history_reports) covered,
   (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='staged') staged,
   (SELECT max(archive_number) FROM app_private.veo_event_archives WHERE state='committed') latest,
   (SELECT count(*)::int FROM public.conversation_export_jobs WHERE status<>'completed') exports,
   public.veo_event_archive_readiness() gate`);
let stage='preflight';
const setup="SET LOCAL timezone='UTC'; SET LOCAL datestyle='ISO,YMD'; SET LOCAL statement_timeout='25s'; SET LOCAL lock_timeout='500ms'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0";
try{
    const maxBatches=Number(process.argv[2]);
    const expected=Number(process.argv[3]);
    assert(process.argv.length===4 && [1,2,3,4].includes(maxBatches) && Number.isSafeInteger(expected) && expected>=173);
    checkRecoveryProtection();
    await db.connect();await beginMaintenance(db,[],report);
    await db.query(setup);
    const before=report.before=await state();
    assert(before.latest===expected && before.keys>=41602 && before.live+before.keys+before.pilot+before.linked>=444447 &&
        before.pilot===before.pilot_directory && before.linked===before.linked_directory &&
        before.pilot>=9426 && before.linked>=388968 &&
        before.covered>=172 && before.exports===0 && before.staged<=1 && before.gate.ready &&
        maxBatches<=before.gate.max_batches && before.db_bytes<400000000);
    const config=await one(`SELECT strpos(pg_get_functiondef('public.veo_event_archive_next(uuid)'::regprocedure),'veo_dense_batches_v1')>0 dense,
      NOT EXISTS(SELECT FROM app_private.veo_event_archive_keys k LEFT JOIN app_private.veo_history_reports h USING(archive_number)
          WHERE h.archive_number IS NULL) covered`);
    assert(config.dense && config.covered);
    await requireArchiveCapacity(db,await sampleArchiveHost());
    await db.query('COMMIT');
    stage='archive';
    const stats=report.operations={};
    const client=createLocalArchiveClient(db,api,stats);
    const verified=new Set();
    report.result=await runEventArchive(client,{enabled:true,manual:true,maxBatches,maxMs:24500,gzipLevel:3,
       beforeCommit:async(m,bytes)=>{
          stage='independent-copy';
          assert(m.row_count<=250 && verified.size<maxBatches && m.archive_number>before.latest);
          const lines=await saveRecovery(m,bytes);
          assert(lines.every(line=>{
              const r=JSON.parse(line);
              return r.status==='done'&&r.last_error===null&&r.lease_until===null;
          }));
          // Check the verified records against the same age and calendar
          // rules that the database will recheck under lock at commit.
          const check=await db.query(`SELECT count(*)::int AS eligible FROM unnest($1::jsonb[]) AS x(item)
             WHERE app_private.veo_archive_age_ok(jsonb_populate_record(NULL::public.veo_event_inbox,x.item))`,[lines]);
          assert.equal(check.rows[0].eligible,lines.length);
          verified.add(m.id);
          stage='archive';
          return true;
       }});
    stage='verify';
    await db.query('BEGIN READ ONLY;'+setup);
    const after=report.after=await state();
    const list=await archiveSnapshot(db,before.latest);
    assert(after.pending_digest===before.pending_digest && after.queued===before.queued && after.errors===before.errors &&
        after.pilot===before.pilot && after.linked===before.linked &&
        after.pilot===after.pilot_directory && after.linked===after.linked_directory &&
        before.live-after.live===report.result.archived_rows && after.keys-before.keys===report.result.archived_rows &&
        after.covered-before.covered===list.length && list.length===report.result.batches);
    await db.query('ROLLBACK');
    let checked=0,messages=0;
    for(const m of list){
       assert(verified.has(m.id));
       const lines=await verifyArchivePair(api,m,report);
       const copy=await readRecovery(m.id);
       assert(lines.length===copy.records.length && lines.every((line,i)=>line===copy.records[i]));
       const r=(await db.query(`WITH restored AS (
         SELECT h.* FROM app_private.veo_unlinked_history($1,'infinity') h
         JOIN app_private.veo_event_archive_keys k ON k.event_key=app_private.veo_archive_key(h.event_key) WHERE k.archive_number=$2
       ), expected AS (
         SELECT line->>'event_key' event_key,(line->>'occurred_at')::timestamptz occurred_at,
           app_private.veo_report_messages(line->'payload') msgs FROM unnest($3::jsonb[]) line
       ), diff AS (
         (SELECT * FROM restored EXCEPT ALL SELECT * FROM expected) UNION ALL
         (SELECT * FROM expected WHERE msgs<>'[]' EXCEPT ALL SELECT * FROM restored)
       ) SELECT (SELECT count(*)::int FROM diff) differences,(SELECT count(*)::int FROM restored) messages,
          (SELECT count(*)::int FROM expected JOIN public.veo_event_inbox USING(event_key)) duplicates`,[m.page_id,m.archive_number,lines])).rows[0];
       assert(r.differences===0&&r.duplicates===0);checked+=lines.length;messages+=r.messages;
    }
    assert(checked===report.result.archived_rows&&report.replacedVersionPairs===0);
    report.verified={checked,messages};
    report.passed=checked>0 && !after.staged && !report.result.deferred;
    if(!report.passed)process.exitCode=1;
}catch(e){await db.query('ROLLBACK').catch(()=>{});report.error={stage,code:e.code||'FAILED',position:e.position};process.exitCode=1}
finally{await db.end();console.log(JSON.stringify(report,null,2))}
