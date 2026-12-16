import assert from 'node:assert/strict';
import {maintenanceClient,beginMaintenance} from './lib/veo-paused-maintenance.mjs';
import {schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
import {controls,idle} from './lib/veo-calendar-handoff.mjs';
import {SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';

const db=maintenanceClient(),step=schemaMigrationPlan().find(s=>s.name.startsWith('202612150028_'));
const out={phase:'preflight',hash:step.sha256};
const one=async(q,p)=>(await db.query(q,p)).rows[0];
try{
    const commit=process.argv[2]==='--commit='+step.sha256;
    assert(process.argv.length===2 || (process.argv.length===3&&commit));
    await db.connect();
    const installed=(await one("SELECT to_regclass('app_private.veo_calendar_history_time') IS NOT NULL ok")).ok;
    await beginMaintenance(db,installed?[]:[step.name],out,{calendarTransfer:true});
    assert((await one(idle,[SHARD_OWNER])).ok);
    await db.query("SET LOCAL statement_timeout='45s'; SET LOCAL timezone='UTC'");
    const before=await one(controls);
    out.phase='schema';
    if(!installed){
        await db.query(step.sql);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
            [step.name,step.sha256,RESTORED_PROJECT]);
    }
    out.indexBytes=(await one("SELECT pg_relation_size('app_private.veo_calendar_history_time')::int n")).n;
    assert((await one(`SELECT pg_database_size(current_database())<350000000
      AND NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) u
      WHERE has_function_privilege(u,'app_private.veo_history_window(uuid,timestamptz,timestamptz,timestamptz,text)','EXECUTE')
      OR has_function_privilege(u,'app_private.veo_unlinked_history(uuid,timestamptz,timestamptz,timestamptz)','EXECUTE')) ok`)).ok);
    await db.query('SAVEPOINT fixture');
    out.phase='parity';
    // Compare a bounded reference range on every linked reporting Page.
    // Use the exact key at a tied timestamp when present, and vary the receipt cutoff.
    const parity=await one(`WITH scopes AS MATERIALIZED (
        SELECT DISTINCT page_id FROM app_private.veo_calendar_messages_compact WHERE history_evidence IS NOT NULL
    ), samples AS MATERIALIZED (
        SELECT page_id,x.* FROM scopes s CROSS JOIN LATERAL (
           SELECT min(occurred_at) lo,max(occurred_at) hi,max(history_received) edge FROM (
             SELECT occurred_at,history_received FROM app_private.veo_calendar_messages_compact
             WHERE page_id=s.page_id AND history_evidence IS NOT NULL ORDER BY occurred_at LIMIT 350
           ) q
        ) x
    ), trials AS MATERIALIZED (
        SELECT s.*,t.* FROM samples s CROSS JOIN LATERAL (
            SELECT s.lo start_at,NULL::text k,now() cutoff
            UNION ALL SELECT s.lo,NULL,s.edge-interval '1 second'
            UNION ALL (SELECT occurred_at,min(event_key),now() FROM veo_routing.calendar_records
             WHERE page_id=s.page_id AND occurred_at BETWEEN s.lo AND s.hi AND evidence IS NOT NULL
             GROUP BY occurred_at HAVING count(*)>1 ORDER BY occurred_at LIMIT 1)
        ) t
    )
    SELECT count(*)::int trials,count(*) FILTER(WHERE k IS NOT NULL)::int ties,
       count(*) FILTER(WHERE old.result IS DISTINCT FROM fresh.result)::int drift
    FROM trials s CROSS JOIN LATERAL (
      SELECT jsonb_agg(to_jsonb(z) ORDER BY occurred_at,event_key) result FROM (
       SELECT * FROM app_private.veo_report_history(s.page_id,s.cutoff,s.start_at,s.hi)
       WHERE s.k IS NULL OR (occurred_at,event_key)>(s.start_at,s.k) ORDER BY occurred_at,event_key LIMIT 251
      ) z
    ) old CROSS JOIN LATERAL (
      SELECT jsonb_agg(to_jsonb(z) ORDER BY occurred_at,event_key) result
       FROM app_private.veo_history_window(s.page_id,s.cutoff,s.start_at,s.hi,s.k) z
    ) fresh`);
    Object.assign(out,parity);
    assert(parity.trials>0 && parity.ties>0 && !parity.drift);
    out.phase='export';
    // Exercise the actual PL/pgSQL body against temporary jobs only.
    await db.query(`CREATE TEMP TABLE export_fixture ON COMMIT DROP AS SELECT * FROM public.conversation_export_jobs WITH NO DATA;
        INSERT INTO pg_temp.export_fixture(id,claim_token,page_id,created_by,status,created_at,expires_at,scope)
        SELECT gen_random_uuid(),gen_random_uuid(),p.id,t.owner_id,'running',now(),now()+interval '1 hour','all'
        FROM public.pages p JOIN public.veo_tenants t ON p.veo_tenant_id=t.id
        WHERE p.id=(SELECT page_id FROM app_private.veo_calendar_messages_compact WHERE history_evidence IS NOT NULL
            GROUP BY page_id ORDER BY count(*) DESC LIMIT 1);
        DO $$ DECLARE def text:=pg_get_functiondef('public.veo_export_history(uuid,uuid)'::regprocedure); BEGIN
            EXECUTE replace(replace(def,'public.veo_export_history(','pg_temp.read_sample('),
              'FROM public.conversation_export_jobs','FROM pg_temp.export_fixture');
        END $$`);
    out.timings=[];
    for(const mode of ['first','next','selected','last']){
        out.phase=mode;
        if(mode==='selected')await db.query(`UPDATE pg_temp.export_fixture e SET scope='selected',next_cursor=NULL,
            contact_ids=(SELECT jsonb_agg(id) FROM (SELECT id FROM public.contacts WHERE page_id=e.page_id LIMIT 5) c)`);
        if(mode==='last')await db.query(`UPDATE pg_temp.export_fixture SET scope='all',
            next_cursor=jsonb_build_object('at',now(),'key','end')::text`);
        const start=Date.now();
        const result=await one(`WITH sample AS MATERIALIZED (SELECT pg_temp.read_sample(id,claim_token) r FROM pg_temp.export_fixture)
           UPDATE pg_temp.export_fixture SET next_cursor=r->>'cursor' FROM sample RETURNING
             (r->>'processed')::int n,jsonb_array_length(r->'events') events,
             (r->>'conversations')::int conversations,r->>'cursor' IS NOT NULL more`);
        out.timings.push({mode,ms:Date.now()-start,...result});
        assert(mode==='last'?result.conversations>0&&!result.more:result.n===250&&result.more);
    }
    await db.query('ROLLBACK TO fixture');
    assert.deepEqual(before,await one(controls));
    await db.query(commit?'COMMIT':'ROLLBACK');
    out.phase=commit?'installed':'rehearsed';
    out.bytes=(await one('SELECT pg_database_size(current_database()) bytes')).bytes;
}catch(e){
    out.error=e.code||e.name;out.position=e.position||e.internalPosition;out.routine=e.routine;
    out.line=e.stack?.match(/install-calendar-export\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
}finally{await db.end().catch(()=>{});console.log(JSON.stringify(out));}
