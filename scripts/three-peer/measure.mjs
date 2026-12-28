// Aggregate-only input for a design rehearsal. No write or production cutover mode.
import assert from 'node:assert/strict';
import pg from 'pg';
import {writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {RESTORED_PROJECT} from '../lib/veo-restored-baseline.mjs';
import {measureCatalog,compareCatalog} from './catalog.mjs';
import {readPart,mergePlan} from './target.mjs';
import {maintenanceClient} from '../lib/veo-paused-maintenance.mjs';
import {secondaryClient} from '../lib/veo-second-database.mjs';
import {candidateOptions} from '../lib/veo-third-database.mjs';
import {canRelieve} from '../lib/veo-live-offload.mjs';
import {SHARD_OWNER,THIRD_HISTORY_OWNER} from '../../src/lib/veo-shard-history.mjs';
import {historyDirectory,expectedHistory} from '../lib/veo-history-directory.mjs';
import {matchingHistoryBatches} from '../lib/veo-headroom.mjs';
import {measureSupport} from './support.mjs';

export async function measure({scheduled=false}={}){
const primary=maintenanceClient(),second=secondaryClient(),third=new pg.Client({...candidateOptions(process.env),query_timeout:45000});
const all=[primary,second,third];
const one=async (c,sql,args)=>(await c.query(sql,args)).rows[0];
let phase='access';
try{
    await primary.connect();
    // Observe the existing history lock without ever denying the ten-minute writer.
    // Any new transfer crossing snapshots must also pass batch parity below.
    const free=await one(primary,`SELECT NOT EXISTS(SELECT FROM pg_locks
        WHERE locktype='advisory' AND granted AND objsubid=1
        AND classid::bigint=((hashtext('veo-online-history')::bigint>>32)&4294967295)
        AND objid::bigint=(hashtext('veo-online-history')::bigint&4294967295)) ok`);
    assert(free.ok);
    if(scheduled)assert(!existsSync(join(process.env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT,'online-pending.json')));
    await Promise.all(all.map(async c=>{
        if(c!==primary)await c.connect();
        await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL lock_timeout='300ms';SET LOCAL statement_timeout='35s'; SET LOCAL idle_in_transaction_session_timeout='150s'; SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL work_mem='6MB'");
    }));
    const health=(await one(primary,'select public.veo_storage_status() s')).s;
    assert(canRelieve(health));
    if(scheduled&&!health.optional_work_paused){
        const window=await one(primary,`SELECT next_check<=clock_timestamp()+interval '3 minutes' imminent
            FROM veo_uptime.checks WHERE task='event-archives'`);
        assert(!window?.imminent);
    }
    const hosts=await Promise.all(all.map(c=>one(c,`SELECT pg_database_size(current_database())::int bytes,
        NOT EXISTS(SELECT FROM pg_index WHERE NOT indisvalid OR NOT indisready) ok,
        to_regclass('public.contacts') IS NOT NULL contacts,
        to_regclass('public.veo_orders') IS NOT NULL orders,
        to_regclass('app_private.veo_calendar_messages_compact') IS NOT NULL calendar,
        to_regprocedure('public.veo_ingest_events(jsonb)') IS NOT NULL ingress`)));
    assert(hosts.every(h=>h.ok));
    phase='archive';
    const history=await historyDirectory(primary);
    assert(history.length&&history.every(b=>!b.mirrored));
    const pilot=(await primary.query('SELECT batch,sum(rows_verified)::int n FROM veo_routing.history GROUP BY batch')).rows;
    const archives=await Promise.all([second,third].map(async(c,i)=>{
        const meta=await one(c,`SELECT (SELECT id FROM veo_messages.identity)=$1 ok,
            (pg_total_relation_size('veo_messages.history')${i?'':"+pg_total_relation_size('veo_messages.history_blocks')"})::int bytes`,[[SHARD_OWNER,THIRD_HISTORY_OWNER][i]]);
        assert(meta.ok);
        const items=(await c.query(i?'SELECT batch,count(*)::int n FROM veo_messages.history GROUP BY batch':
          `SELECT batch,sum(n)::int n FROM (SELECT batch,cardinality(items) n FROM veo_messages.history_blocks
          UNION ALL SELECT batch,1 FROM veo_messages.history) t GROUP BY batch`)).rows;
        const required=expectedHistory(history,i?'third_count':'second_count');
        if(!i)required.push(...pilot);
        assert(matchingHistoryBatches(required,items));
        return {bytes:meta.bytes,rows:items.reduce((n,b)=>n+b.n,0)};
    }));
    phase='dependencies';
    const dependencies=await one(primary,`SELECT (SELECT count(DISTINCT conrelid)::int FROM pg_constraint
        WHERE contype='f' AND confrelid='public.contacts'::regclass) contact_fks,
        count(*) FILTER(WHERE prosrc ~* '\\mcontacts\\M')::int contact_functions,
        count(*) FILTER(WHERE prosrc ilike '%veo_calendar_messages_compact%')::int calendar_functions,
        count(*) FILTER(WHERE prosrc ilike '%veo_orders%')::int order_functions
        FROM pg_proc WHERE pronamespace IN ('public'::regnamespace,'veo_routing'::regnamespace,'app_private'::regnamespace)`);
    phase='calendar';
    // Compute each sender's calendar weight once. Only anonymous bucket counts leave SQL.
    const calendar=(await primary.query(`WITH groups AS MATERIALIZED (
        SELECT page_id,client_psid,count(*)::int messages,count(history_number)::int linked,
            count(*) FILTER (WHERE occurred_at>=now()-interval '28 days' AND occurred_at<=now())::int activity
        FROM app_private.veo_calendar_messages_compact GROUP BY 1,2
    ), slots AS MATERIALIZED (
        SELECT g.*,veo_routing.slot(p.veo_tenant_id,g.page_id,app_private.veo_calendar_unpack_psid(g.client_psid)) slot
        FROM groups g LEFT JOIN public.pages p ON p.id=g.page_id
    ) SELECT slot,sum(messages)::int messages,sum(linked)::int linked,sum(activity)::int activity
        FROM slots GROUP BY 1 ORDER BY 1`)).rows;
    assert(calendar.every(r=>Number.isInteger(r.slot)));
    phase='contacts';
    const contacts=(await primary.query(`WITH people AS MATERIALIZED (
        SELECT c.id,veo_routing.slot(p.veo_tenant_id,c.page_id,c.psid) slot,l.id IS NOT NULL pinned,
            CASE WHEN l.id IS NOT NULL THEN l.owner_id ELSE b.owner_id END owner
        FROM public.contacts c LEFT JOIN public.pages p ON p.id=c.page_id
        LEFT JOIN veo_routing.lanes l ON l.page_id=c.page_id AND l.psid=c.psid AND l.tenant_id=p.veo_tenant_id
        LEFT JOIN veo_routing.buckets b ON b.slot=veo_routing.slot(p.veo_tenant_id,c.page_id,c.psid)
    ), finance AS (SELECT o.contact_id,count(DISTINCT o.id)::int orders,count(p.id)::int payments
        FROM public.veo_orders o LEFT JOIN public.veo_payments p ON p.order_id=o.id GROUP BY 1)
    SELECT slot,count(*)::int contacts,count(*) FILTER(WHERE pinned)::int pinned,
        count(*) FILTER(WHERE owner=$1)::int AS "second",count(*) FILTER(WHERE owner=$2)::int AS "third",
        coalesce(sum(orders),0)::int orders,coalesce(sum(payments),0)::int payments
        FROM people LEFT JOIN finance f ON f.contact_id=people.id GROUP BY slot ORDER BY slot`,
        [SHARD_OWNER,THIRD_HISTORY_OWNER])).rows;
    assert(contacts.every(r=>Number.isInteger(r.slot)&&r.contacts===r.second+r.third));
    const totals=await one(primary,`SELECT now() measured_at,(SELECT count(*)::int FROM public.contacts) contacts,
        (SELECT count(*)::int FROM public.veo_orders) orders,(SELECT count(*)::int FROM public.veo_payments) payments,
        pg_total_relation_size('public.contacts')::int contact_bytes,
        pg_total_relation_size('app_private.veo_calendar_messages_compact')::int calendar_bytes,
        pg_total_relation_size('public.veo_orders')::int order_bytes,pg_total_relation_size('public.veo_payments')::int payment_bytes`);
    for(const k of ['contacts','orders','payments'])assert(contacts.reduce((n,r)=>n+r[k],0)===totals[k]);
    assert.equal(calendar.reduce((n,r)=>n+r.linked,0),history.reduce((n,r)=>n+r.n,0));
    const rows=Array.from({length:1024},(_,slot)=>({slot,contacts:0,pinned:0,second:0,third:0,orders:0,payments:0,
        messages:0,linked:0,activity:0,...contacts.find(r=>r.slot===slot),...calendar.find(r=>r.slot===slot)}));
    phase='support';
    const support=await measureSupport(primary);
    phase='legacy';
    const legacy=(await primary.query(`SELECT veo_routing.slot(l.tenant_id,l.page_id,l.psid) slot,count(*)::int n
        FROM veo_routing.offloaded o LEFT JOIN veo_routing.lanes l ON l.id=o.lane_id
        GROUP BY 1 ORDER BY 1`)).rows;
    for(const r of rows)r.legacy=0;
    for(const r of legacy){
        assert(Number.isInteger(r.slot)&&rows[r.slot]?.pinned>0);
        rows[r.slot].legacy=r.n;
    }
    assert.equal(legacy.reduce((a,r)=>a+r.n,0),pilot.reduce((a,r)=>a+r.n,0));
    totals.legacy_bytes=(await one(primary,"SELECT pg_total_relation_size('veo_routing.offloaded')::int bytes")).bytes;
    const snapshot={hosts,archives,dependencies,totals,rows,support};
    let catalog,prepared;
    if(scheduled){
        phase='prepared_map';
        prepared=mergePlan(await Promise.all(all.map(db=>readPart(db))));
        phase='catalog';
        catalog=compareCatalog(await Promise.all(all.map(db=>measureCatalog(db))));
    }
    await Promise.all(all.map(c=>c.query('ROLLBACK')));
    return {snapshot,catalog,prepared};
}catch(e){throw Object.assign(new Error('Measurement failed'),{phase,code:e.code||e.name});}
finally{await Promise.allSettled(all.map(c=>c.end()));}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)try{
    assert.equal(process.argv.length,2);
    const {snapshot}=await measure();
    writeFileSync('.vercel/three-peer-load.json',JSON.stringify(snapshot),{mode:0o600});
    const {hosts,archives,dependencies,totals}=snapshot;
    console.log({phase:'measured',hosts,archives,dependencies,totals});
}catch(e){console.error({phase:e.phase,code:e.code||e.name});process.exitCode=1;}
