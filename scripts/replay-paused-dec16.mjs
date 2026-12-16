// One-off recovery of the reviewed December snapshot. No provider handlers,
// scheduling, archive deletion or customer delivery in the write transaction.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {offlineReplay,snapshotSql} from './lib/veo-paused-replay.mjs';
import {controls,idle} from './lib/veo-calendar-handoff.mjs';
import {SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';
import {backupHistory} from './lib/veo-handoff-backup.mjs';
import {digest} from './lib/database-migration-safety.mjs';
import {verifyDeployment} from './verify-veo-vercel.mjs';

const db=maintenanceClient(),out={committed:false,phase:'preflight'};
const one=async(q,p)=>(await db.query(q,p)).rows[0];
const apply=process.argv[2];
const check=`SELECT
  NOT EXISTS(SELECT FROM public.chatbot_follow_up_jobs WHERE status IN ('pending','processing','ready_manual','waiting_response'))
  AND NOT EXISTS(SELECT FROM public.workflow_automations)
  AND NOT EXISTS(SELECT FROM public.contact_conversion_cache f JOIN public.contacts c ON c.id=f.contact_id
      JOIN public.veo_event_inbox i ON i.page_id=c.page_id AND i.conversation_key=c.page_id::text||':'||c.psid
      WHERE i.status<>'done')
  AND NOT EXISTS(SELECT FROM public.veo_contact_demographics WHERE status='processing')
  AND NOT EXISTS(SELECT FROM public.veo_background_job_leases WHERE leased_until>now())
  AND pg_database_size(current_database())<345000000 ok`;
const guard=`SELECT
  (SELECT string_agg(pg_get_triggerdef(oid)||tgenabled::text,'|' ORDER BY oid)
     FROM pg_trigger WHERE NOT tgisinternal AND tgrelid=ANY(ARRAY['public.chatbot_contact_states'::regclass,
       'public.veo_event_inbox'::regclass,'public.ad_contact_sources'::regclass,'public.ad_referral_events'::regclass,
       'public.ad_source_catalog'::regclass,'public.veo_contact_demographics'::regclass,'public.contact_conversion_cache'::regclass])) triggers,
  (SELECT string_agg(pg_get_functiondef(oid),'|' ORDER BY oid) FROM pg_proc
    WHERE pronamespace IN ('public'::regnamespace,'app_private'::regnamespace)
    AND proname IN ('record_contact_ad_event','record_standalone_ad_referral','mark_conversion_source_dirty',
      'veo_demographic_event','veo_event_conversation_lane','cancel_chatbot_jobs_on_pause',
      'enforce_chatbot_ownership','veo_demographic_enqueue','update_updated_at_column','veo_can_page')) functions`;
const related=`WITH peers AS MATERIALIZED (
  SELECT DISTINCT page_id,split_part(conversation_key,':',2) psid FROM public.veo_event_inbox WHERE status<>'done'
), people AS MATERIALIZED (
  SELECT c.id FROM peers p JOIN public.contacts c USING(page_id,psid)
), ads AS (
  SELECT DISTINCT (args->>'p_page_id')::uuid pg,args#>>'{p_referral,ad_id}' ad FROM pg_temp.actions
)
SELECT 'source' kind,row_to_json(t)::text line FROM public.ad_contact_sources t JOIN people p ON t.contact_id=p.id
UNION ALL SELECT 'referral',row_to_json(t)::text FROM public.ad_referral_events t JOIN peers USING(page_id,psid)
UNION ALL SELECT 'catalog',row_to_json(t)::text FROM public.ad_source_catalog t JOIN ads ON t.page_id=ads.pg AND t.ad_id=ads.ad
UNION ALL SELECT 'demographic',row_to_json(t)::text FROM public.veo_contact_demographics t JOIN people p ON t.contact_id=p.id
ORDER BY 1,2`;
const run=`DO $work$
DECLARE r record; a jsonb; s jsonb;
BEGIN
 FOR r IN SELECT * FROM pg_temp.actions ORDER BY ordinal LOOP
    a:=r.args;
    CASE r.name
      WHEN 'record_contact_ad_event' THEN
        PERFORM public.record_contact_ad_event((a->>'p_page_id')::uuid,(a->>'p_contact_id')::uuid,
          a->>'p_event_key',(a->>'p_event_at')::timestamptz,a->>'p_event_kind',(a->>'p_is_inquiry')::boolean,
          a->>'p_message_id',a->'p_referral',(a->>'p_prior_first_at')::timestamptz);
      WHEN 'record_standalone_ad_referral' THEN
        PERFORM public.record_standalone_ad_referral((a->>'p_page_id')::uuid,a->>'p_psid',
          a->>'p_event_key',(a->>'p_event_at')::timestamptz,a->'p_referral');
      WHEN 'mark_conversion_source_dirty' THEN
        -- No cache exists for these conversations, checked under lock.
        CONTINUE;
      ELSE RAISE EXCEPTION 'Unknown historical operation';
    END CASE;
    IF r.stop IS NOT NULL THEN
      s:=r.stop;
      INSERT INTO public.chatbot_contact_states(page_id,contact_id,status,stop_reason,started_at,
        window_expires_at,stopped_at,last_inbound_at)
      VALUES((s->>'page_id')::uuid,(s->>'contact_id')::uuid,'stopped',s->>'stop_reason',
        (s->>'started_at')::timestamptz,(s->>'window_expires_at')::timestamptz,now(),(s->>'last_inbound_at')::timestamptz);
    END IF;
 END LOOP;
END $work$`;
const protectedRows=`SELECT count(*)::int n,
  encode(sha256(convert_to(string_agg(md5((to_jsonb(i)-'status'-'conversation_key'-'last_error')::text),
    '' ORDER BY i.event_key COLLATE "C"),'UTF8')),'hex') signature
  FROM public.veo_event_inbox i JOIN pg_temp.actions a ON i.event_key=a.key`;
const results=`SELECT
  count(*) FILTER(WHERE i.status='done' AND i.last_error IS NULL AND i.conversation_key IS NULL)::int finished,
  count(*) FILTER(WHERE a.name='record_contact_ad_event' AND EXISTS(SELECT FROM public.ad_contact_sources t
    WHERE t.contact_id=(a.args->>'p_contact_id')::uuid AND t.page_id=i.page_id))::int sources,
  count(*) FILTER(WHERE (a.name='record_standalone_ad_referral' OR a.args->'p_referral'<>'{}'::jsonb)
    AND NOT EXISTS(SELECT FROM public.ad_referral_events t WHERE t.event_key=a.args->>'p_event_key'
      AND t.page_id=i.page_id AND t.referral=a.args->'p_referral'))::int missing_referrals,
  count(*) FILTER(WHERE a.stop IS NOT NULL AND EXISTS(SELECT FROM public.chatbot_contact_states t
    WHERE t.page_id=i.page_id AND t.contact_id=(a.stop->>'contact_id')::uuid AND t.status='stopped'
      AND t.stop_reason='refusal'))::int refusals,
  count(*) FILTER(WHERE a.name='record_contact_ad_event' AND i.payload#>>'{entry,0,messaging,0,message,text}' IS NOT NULL
    AND i.payload#>>'{entry,0,messaging,0,message,is_deleted}' IS DISTINCT FROM 'true'
    AND NOT EXISTS(SELECT FROM public.veo_contact_demographics d WHERE d.page_id=i.page_id
      AND d.contact_id=(a.args->>'p_contact_id')::uuid AND d.status='queued'))::int missing_analysis
  FROM pg_temp.actions a JOIN public.veo_event_inbox i ON i.event_key=a.key`;
try{
    assert(!apply || /^--commit=[a-f0-9]{64}$/.test(apply));
    const replay=await offlineReplay();
    await db.connect();
    await beginMaintenance(db,[],out,{calendarTransfer:true});
    await db.query("SET LOCAL timezone='UTC'; SET LOCAL statement_timeout='22s'");
    assert((await one(idle,[SHARD_OWNER])).ok);
    assert((await one(check)).ok);
    const before=await one(controls);
    assert(before.pending===2082 && before.errors===120);
    out.phase='offline';
    const rows=(await db.query(snapshotSql)).rows;
    assert.equal(rows.length,before.pending);
    const actions=await replay.plan(rows);
    out.actions=Object.fromEntries(['record_contact_ad_event','record_standalone_ad_referral','mark_conversion_source_dirty']
        .map(name=>[name,actions.filter(a=>a.name===name).length]));
    assert.deepEqual(Object.values(out.actions),[582,17,1483]);
    const stops=actions.filter(a=>a.stop);
    assert(stops.length===1 && stops[0].stop.stop_reason==='refusal');
    out.phase='backup';
    await db.query(`CREATE TEMP TABLE actions ON COMMIT DROP AS
        SELECT n ordinal,x->>'key' key,x->>'name' name,x->'args' args,x->'stop' stop
        FROM jsonb_array_elements($1) WITH ORDINALITY AS a(x,n)`,[JSON.stringify(actions)]);
    await db.query('ALTER TABLE pg_temp.actions ADD PRIMARY KEY(key); ANALYZE pg_temp.actions');
    const prior=(await db.query(related)).rows;
    const records=[...rows.map(r=>({kind:'inbox',line:r.original})),...prior];
    const backup=backupHistory(records);
    assert.deepEqual(backup.restored,records);
    out.backup=backup.hash;
    out.backupRows=records.length;
    const version=digest(readFileSync(new URL(import.meta.url)))+digest(readFileSync(new URL('./lib/veo-paused-replay.mjs',import.meta.url)));
    out.fingerprint=digest(JSON.stringify([version,replay.version,await one(guard),before,rows,out.backup,
        actions.map(a=>[a.key,a.name,a.args,a.stop?.stop_reason])]));
    if(apply){
        const trial=JSON.parse(readFileSync('../../.report-work/repair-20261216/replay-trial.json','utf8').replace(/^\uFEFF/,''));
        assert(trial.phase==='verified' && trial.committed===false && trial.fingerprint===out.fingerprint);
        assert.equal(apply,'--commit='+out.fingerprint);
    }
    out.phase='lock';
    assert((await verifyDeployment()).paused);
    await db.query(`LOCK TABLE public.veo_event_inbox,public.contacts,public.pages,public.veo_tenants,
        public.workflow_automations,public.chatbot_contact_states,public.chatbot_follow_up_jobs,
        public.veo_contact_demographics,public.ad_contact_sources,public.ad_source_catalog,public.ad_referral_events,
        public.contact_conversion_cache IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    assert((await one(check)).ok);
    assert.deepEqual(await one(controls),before);
    assert.deepEqual((await db.query(snapshotSql)).rows,rows);
    assert.deepEqual((await db.query(related)).rows,prior);
    const immutable=await one(protectedRows);
    assert.equal(immutable.n,2082);
    out.phase='attribution';
    await db.query(run);
    out.phase='completion';
    const changed=await db.query(`UPDATE public.veo_event_inbox i SET status='done',last_error=NULL
        FROM pg_temp.actions a WHERE i.event_key=a.key AND i.status='queued' AND i.lease_until IS NULL`);
    assert.equal(changed.rowCount,2082);
    out.phase='verify';
    assert.deepEqual(await one(protectedRows),immutable);
    out.result=await one(results);
    assert.deepEqual(out.result,{finished:2082,sources:582,missing_referrals:0,refusals:1,missing_analysis:0});
    const after=await one(controls);
    assert.deepEqual(after,{...before,pending:0,errors:0,pending_signature:null});
    assert((await one(check)).ok && (await one(idle,[SHARD_OWNER])).ok);
    out.phase='transaction';
    await db.query(apply?'COMMIT':'ROLLBACK');
    out.committed=!!apply;
    const actual=await one(controls);
    assert.deepEqual(actual,apply?after:before);
    delete actual.pending_signature;
    out.live=actual;
    out.phase='verified';
}catch(error){
    await db.query('ROLLBACK').catch(()=>{});
    out.error=error.code||error.name;
    out.line=error.stack?.match(/replay-paused-dec16.mjs:(\d+)/)?.[1];
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(out,null,2));
}
