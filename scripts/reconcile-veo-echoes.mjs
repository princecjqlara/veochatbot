// Paused-project maintenance. The runner never invokes a delivery API.
// Only original status and derived conversation_key change. Retain the entire payload.
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {sampleArchiveHost} from './lib/veo-archive-maintenance.mjs';
import {digest} from './lib/database-migration-safety.mjs';

const db=maintenanceClient();
db.on('error',()=>{process.exitCode=1;});
const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
const report={passed:false,started:new Date().toISOString(),committed:0,steps:[]};
const summary=()=>one(`SELECT pg_database_size(current_database())::int AS bytes,
    pg_total_relation_size('public.veo_event_inbox')::int AS inbox,
    pg_relation_filenode('public.veo_event_inbox') AS heap,
    count(*)::int AS pending,count(*) FILTER(WHERE last_error IS NOT NULL)::int AS errors,
    count(*) FILTER(WHERE status<>'queued' OR lease_until IS NOT NULL)::int AS busy,
    sum(attempts)::int attempts FROM public.veo_event_inbox WHERE status<>'done'`);
const lock=`LOCK TABLE public.veo_event_inbox IN SHARE ROW EXCLUSIVE MODE NOWAIT;
    LOCK TABLE public.pages,public.contacts,public.workflow_automations,public.contact_conversion_cache,
        public.outbound_message_events,app_private.veo_calendar_messages_compact,app_private.veo_event_archive_keys,
        public.conversation_export_jobs IN SHARE MODE NOWAIT`;
const enqueue=`CREATE TEMP TABLE reviewed ON COMMIT DROP AS
    SELECT r.k,r.lane,r.can_finish FROM app_private.veo_echo_review($1::text,2000) r`;
const scan=`SELECT count(*)::int n,max(lane) AS cursor,count(*) FILTER(WHERE can_finish)::int safe
    FROM pg_temp.reviewed`;
const snapshot=`SELECT encode(sha256(convert_to(i.event_key,'UTF8')),'hex') tag,
    encode(sha256(convert_to((to_jsonb(i)-'status'-'conversation_key')::text,'UTF8')),'hex') body
    FROM pg_temp.reviewed r JOIN public.veo_event_inbox i ON i.event_key=r.k
    WHERE r.can_finish ORDER BY i.event_key`;
const opts="SET LOCAL timezone='UTC';SET LOCAL jit=off;SET LOCAL statement_timeout='25s';SET LOCAL lock_timeout='500ms'; SET LOCAL work_mem='3MB';SET LOCAL max_parallel_workers_per_gather=0;SET LOCAL idle_in_transaction_session_timeout='30s'";
const token=process.argv[2];
let stage='preflight';
try{
    assert(process.argv.length===2 || (process.argv.length===3 && /^--commit=[a-f0-9]{64}$/.test(token)));
    await db.connect();
    await beginMaintenance(db,[],report);
    await db.query(opts);
    const before=report.before=await summary();
    assert(before.heap===23493 && before.errors===120 && before.attempts===14777 && !before.busy && before.pending<=49545);
    const check=await one(`SELECT count(*)=4 AND bool_and(tgenabled='O') AND
      bool_and(tgname IN ('veo_archive_replay_guard','veo_calendar_message_inserted','veo_demographic_new_message','veo_event_conversation_lane')) ok,
      (SELECT strpos(prosrc,'is_echo')>0 FROM pg_proc WHERE oid='public.veo_demographic_event()'::regprocedure) echo,
      (SELECT count(*)=0 FROM pg_replication_slots) no_slots
      FROM pg_trigger WHERE tgrelid='public.veo_event_inbox'::regclass AND NOT tgisinternal`);
    assert(check.ok && check.echo && check.no_slots);
    const config=await one(`SELECT md5(string_agg(prosrc,chr(10) ORDER BY proname)) h FROM pg_proc
        WHERE proname IN ('veo_echo_review','veo_plain_page_echo','veo_demographic_event','veo_event_conversation_lane')
        AND pronamespace IN ('app_private'::regnamespace,'public'::regnamespace)`);
    report.fingerprint=digest(JSON.stringify([config.h,before.heap,before.pending,before.attempts,before.errors]));
    if(token)assert.equal(token,'--commit='+report.fingerprint);
    await db.query('ROLLBACK');
    const raw=token?readFileSync('../../.report-work/reconcile-veo-echoes-trial.json'):null;
    const trial=raw?JSON.parse(raw.toString(raw.readUInt16LE(0)===0xfeff?'utf16le':'utf8').replace(/^\uFEFF/,'')):null;
    if(token)assert(trial?.passed && trial.fingerprint===report.fingerprint && !trial.committed);
    const directory='.vercel/echo-receipts-'+Date.now();
    if(token)mkdirSync(directory,{recursive:true});
    let cursor=null;
    for(let i=0;i<32;i++){
        stage='capacity';
        if(i%3===0){
            for(let attempt=0;;attempt++){
                const h=await sampleArchiveHost();
                if(h.memory_available_bytes>96*1048576 && h.disk_available_bytes>850*1048576 &&
                    h.load_1m<1 && h.load_5m<1 && Math.abs(Date.now()/1000-h.resource_sample_epoch)<90)break;
                report.waits=(report.waits||0)+1;
                assert(attempt<8 && h.disk_available_bytes>850*1048576);
                await delay(20000);
            }
        }
        stage='selection';
        await db.query('BEGIN;'+opts);
        assert((await one(`SELECT pg_try_advisory_xact_lock(hashtext('veobot_project_schema_install'))
            AND pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0))
            AND NOT EXISTS(SELECT FROM cron.job WHERE active)
            AND NOT EXISTS(SELECT FROM public.veo_background_job_leases WHERE leased_until>now())
            AND NOT EXISTS(SELECT FROM app_private.veo_event_archive_control WHERE lease_until>now())
            AND pg_database_size(current_database())<625000000 ok`)).ok);
        if(token)await db.query(lock);
        await db.query(enqueue,[cursor]);
        const part=await one(scan);
        if(!part.n){await db.query('ROLLBACK');break;}
        // Never cut through a lane at a page boundary. Leave an exceptionally
        // long lane to the ordinary ordered handler.
        if(part.n===2000){
            const lower=await one('SELECT max(lane) AS cursor FROM pg_temp.reviewed WHERE lane<$1',[part.cursor]);
            if(lower.cursor){
                await db.query('DELETE FROM pg_temp.reviewed WHERE lane=$1',[part.cursor]);
                cursor=lower.cursor;
            }else throw Error('Unbounded lane');
        }else cursor=part.cursor;
        const batch=await one(scan);
        const step={checked:batch.n,eligible:batch.safe};
        if(token)assert.deepEqual(step,trial.steps[i]);
        if(batch.safe){
            stage='evidence';
            const saved=(await db.query(snapshot)).rows;
            assert.equal(saved.length,batch.safe);
            assert.equal(new Set(saved.map(r=>r.tag)).size,saved.length);
            if(token){
                writeFileSync(directory+'/'+i+'.json',JSON.stringify(saved),{flag:'wx',flush:true});
                stage='finish';
                const changed=await db.query(`UPDATE public.veo_event_inbox i SET status='done'
                    FROM pg_temp.reviewed r WHERE r.can_finish AND i.event_key=r.k AND i.status='queued'
                    AND i.attempts=0 AND i.lease_until IS NULL AND i.last_error IS NULL AND i.conversation_key=r.lane`);
                assert.equal(changed.rowCount,batch.safe);
                const verified=await one(`SELECT count(*)::int n FROM pg_temp.reviewed r JOIN public.veo_event_inbox i
                    ON i.event_key=r.k WHERE r.can_finish AND i.status='done' AND i.conversation_key IS NULL`);
                assert.equal(verified.n,batch.safe);
                assert.deepEqual((await db.query(snapshot)).rows,saved);
            }
        }
        await db.query(token?'COMMIT':'ROLLBACK');
        report.steps.push(step);
        if(token)report.committed+=batch.safe;
        if(token && batch.safe){
            stage='reuse';
            await db.query('VACUUM (INDEX_CLEANUP ON, TRUNCATE OFF, PARALLEL 0) public.veo_event_inbox');
            step.bytes=(await one('SELECT pg_database_size(current_database())::int bytes')).bytes;
        }
        if(part.n<2000)break;
        await delay(token?2200:1000);
    }
    stage='verify';
    await db.query('BEGIN READ ONLY;'+opts);
    const after=report.after=await summary();
    await db.query('ROLLBACK');
    assert.equal(report.steps.reduce((s,p)=>s+p.checked,0),before.pending);
    assert.equal(after.pending,before.pending-report.committed);
    for(const k of ['heap','attempts','errors','busy'])assert.equal(after[k],before[k]);
    report.passed=true;
}catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
