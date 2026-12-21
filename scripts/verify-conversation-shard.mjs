// Read-only verification. Report aggregate counts, never credentials or identifiers.
import assert from 'node:assert/strict';
import {createClient} from '@supabase/supabase-js';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {ownerHistoryLayout,secondaryClient} from './lib/veo-second-database.mjs';
import {historyCodec,readShardedEvent,SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';

const core=maintenanceClient(), owner=secondaryClient(), codec=historyCodec();
const api=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,
    {auth:{persistSession:false,autoRefreshToken:false}});
const out={phase:'connect'};
try {
    await Promise.all([core.connect(),owner.connect()]);
    for(const db of [core,owner])await db.query(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
        SET LOCAL statement_timeout='16s'; SET LOCAL timezone='UTC'; SET LOCAL datestyle='ISO, MDY';
        SET LOCAL jit=off; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL work_mem='2MB'`);
    out.phase='directory';
    const account=(await core.query(`SELECT count(*)::int lanes,coalesce(sum(h.rows_verified),0)::int events,
        count(distinct h.batch)::int batches, count(distinct l.page_id)::int pages,
        (SELECT count(*)::int FROM veo_routing.pages WHERE route_writes) routing_pages,
        (SELECT count(*)::int FROM public.veo_event_inbox WHERE status<>'done') pending,
        pg_database_size(current_database()) core_bytes
        FROM veo_routing.history h JOIN veo_routing.lanes l ON l.id=h.lane_id WHERE l.owner_id=$1`,[SHARD_OWNER])).rows[0];
    Object.assign(out,account);
    const linked=(await core.query("SELECT to_regclass('veo_routing.calendar_batches') IS NOT NULL ok")).rows[0].ok;
    const history=linked?(await core.query('SELECT batch,rows_verified FROM veo_routing.calendar_batches WHERE owner_id=$1',[SHARD_OWNER])).rows:[];
    out.calendarEvents=history.reduce((n,b)=>n+b.rows_verified,0);
    const layout=await ownerHistoryLayout(owner);
    out.phase='owner-count';
    const actual=(await owner.query(`SELECT count(*)::int stored,
        ${layout.bytes} history_bytes FROM ${layout.records}
        WHERE EXISTS (SELECT FROM veo_messages.identity WHERE id=$1)`,[SHARD_OWNER])).rows[0];
    Object.assign(out,actual);
    assert.equal(account.events+out.calendarEvents,actual.stored);
    if(history.length){
        out.phase='batch-counts';
        const counts=await owner.query(`SELECT batch,count(*)::int n FROM ${layout.records} GROUP BY batch`);
        const batches=new Map(counts.rows.map(r=>[r.batch,r.n]));
        assert(history.every(r=>r.rows_verified===batches.get(r.batch)));
    }
    out.phase='source';
    const moved=(await core.query("SELECT to_regclass('veo_routing.offloaded') IS NOT NULL ok")).rows[0].ok;
    const cold=moved ? (await core.query(`SELECT h.batch,l.page_id page,l.tenant_id tenant,l.owner_id owner,
        o.event_key key,encode(o.fingerprint,'hex') digest,v.owner_id actor,l.id lane,h.rows_verified
        FROM veo_routing.offloaded o JOIN veo_routing.lanes l ON l.id=o.lane_id
        JOIN veo_routing.history h ON h.lane_id=l.id
        JOIN public.pages p ON p.id=l.page_id AND p.veo_enabled AND p.veo_tenant_id=l.tenant_id
        JOIN public.veo_tenants v ON v.id=l.tenant_id
        WHERE l.owner_id=$1 AND o.received_at<=h.through_at
          AND NOT EXISTS(SELECT FROM public.veo_event_inbox i WHERE i.event_key=o.event_key)`,[SHARD_OWNER])).rows : [];
    out.offloaded=cold.length;
    const remaining=moved ? ' AND NOT EXISTS(SELECT FROM veo_routing.offloaded o WHERE o.lane_id=h.lane_id)' : '';
    const source=account.events===cold.length ? cold : (await core.query(`WITH selected AS MATERIALIZED (
        SELECT DISTINCT page_id FROM veo_routing.lanes WHERE owner_id=$1
    ), candidates AS MATERIALIZED (
        SELECT i.event_key,i.page_id,i.received_at,veo_routing.history_peer(i.payload) peer,
            encode(sha256(convert_to(row_to_json(i)::text,'UTF8')),'hex') digest
        FROM public.veo_event_inbox i JOIN selected USING(page_id)
        WHERE i.status='done' AND i.last_error IS NULL AND i.lease_until IS NULL AND i.payload<>'{}'
    ) SELECT h.batch,l.page_id page,l.tenant_id tenant,l.owner_id owner,i.event_key key,i.digest,
        a.user_id actor,l.id lane,h.rows_verified
        FROM candidates i JOIN veo_routing.lanes l ON l.page_id=i.page_id AND l.psid=i.peer
        JOIN veo_routing.history h ON h.lane_id=l.id AND i.received_at<=h.through_at
        JOIN public.pages p ON p.id=l.page_id AND p.veo_tenant_id=l.tenant_id
        JOIN LATERAL (SELECT user_id FROM public.veo_accounts WHERE active AND role='owner'
            AND tenant_id=p.veo_tenant_id LIMIT 1) a ON true WHERE l.owner_id=$1${remaining}`,[SHARD_OWNER])).rows.concat(cold);
    await core.query('ROLLBACK');
    assert.equal(source.length,account.events);
    const expected=new Map(),lanes=new Map(),samples=new Map();
    for(const row of source){
        expected.set(codec.lookup(row,row.key),row);
        lanes.set(row.lane,(lanes.get(row.lane)||0)+1);
        samples.set(row.page,row);
    }
    assert.equal(lanes.size,account.lanes);
    assert(source.every(row=>lanes.get(row.lane)===row.rows_verified));
    assert.equal(samples.size,account.pages);
    out.phase='restore';
    let verified=0;
    // Use the batch index. Sorting by keyed lookup and excluding all other
    // batches would force random reads across the entire archive.
    for(const batch of new Set(source.map(r=>r.batch))){
        // Bound each network response while retaining the same read-only snapshot.
        await owner.query(`DECLARE checkrows NO SCROLL CURSOR FOR
            SELECT encode(lookup,'hex') id,encode(sealed,'hex') ciphertext,batch
            FROM ${layout.records} WHERE batch=$1`,[batch]);
        let batchRows=0;
        for(;;){
            const result=await owner.query('FETCH 250 FROM checkrows');
            if(!result.rows.length)break;
            batchRows+=result.rows.length;
            assert(batchRows<=10000);
            for(const r of result.rows){
                const row=expected.get(r.id);
                assert(row && row.batch===r.batch);
                codec.open(row,row.key,r.ciphertext);
                expected.delete(r.id);
                verified++;
            }
        }
        await owner.query('CLOSE checkrows');
        assert(batchRows>0);
    }
    assert.equal(expected.size,0);
    await owner.query('ROLLBACK');
    out.verified=verified;
    out.phase='api';
    for(const r of samples.values()){
        const body=await readShardedEvent(api,r.actor,r.page,r.key,AbortSignal.timeout(15000));
        assert(body);
    }
    out.apiSamples=samples.size;
    out.phase='verified';
} catch(e){
    out.error=e.code||e.name;
    process.exitCode=1;
} finally{
    await Promise.allSettled([core.end(),owner.end()]);
    console.log(JSON.stringify(out));
}
