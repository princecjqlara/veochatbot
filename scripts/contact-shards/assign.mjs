// Run after deploying both readers. Default rehearses the entire change and rolls back.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {maintenanceClient} from '../lib/veo-paused-maintenance.mjs';
import {RESTORED_PROJECT} from '../lib/veo-restored-baseline.mjs';
import {placementTarget} from '../lib/veo-history-capacity.mjs';
import {readOwnerCapacity,readStandbyCapacity} from '../../src/lib/veo-owner-capacity.mjs';
import {SHARD_OWNER,THIRD_HISTORY_OWNER,historyCodec} from '../../src/lib/veo-shard-history.mjs';
import {customerDestination} from '../../src/lib/veo-customer-shards.mjs';

const owners=[SHARD_OWNER,THIRD_HISTORY_OWNER],db=maintenanceClient();
const apply=process.argv[2]==='--apply';
const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
const layout=()=>one(`SELECT count(*)::int AS "total",
    count(*) FILTER(WHERE owner_id IS NULL AND generation=1)::int AS "local",
    count(*) FILTER(WHERE owner_id=$1 AND generation=1)::int AS "second",
    count(*) FILTER(WHERE owner_id=$2 AND generation=2)::int AS "third"
    FROM veo_routing.buckets`,owners);
const report={apply,phase:'configuration'};
try {
    assert(process.argv.length===(apply?3:2));
    assert(process.env.VEO_CONVERSATION_ROUTING==='false'&&process.env.VEO_SHARD_02_READS==='true');
    for(const owner of owners){customerDestination(owner);historyCodec(process.env,owner);}
    const samples=await Promise.all([readOwnerCapacity(),readStandbyCapacity()]);
    report.bytes=samples.map(s=>s.database_bytes);
    for(const s of samples)assert(s.database_bytes<placementTarget&&s.disk_available_bytes>900000000);
    report.phase='locks';
    await db.connect();
    await db.query("BEGIN; SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='8s'; SET LOCAL idle_in_transaction_session_timeout='12s'; SET LOCAL jit=off");
    assert((await one("SELECT pg_try_advisory_xact_lock(hashtext('veo-online-history')) ok")).ok);
    assert(!existsSync(join(process.env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT,'online-pending.json')));
    await db.query('LOCK TABLE veo_routing.pages,veo_routing.buckets,veo_routing.lanes,veo_routing.destinations,veo_routing.tickets IN SHARE ROW EXCLUSIVE MODE NOWAIT');
    report.phase='preconditions';
    assert((await one(`SELECT NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
        AND NOT EXISTS(SELECT FROM veo_routing.tickets)
        AND (SELECT count(*) FROM veo_routing.destinations WHERE id IN ($1,$2) AND NOT accepting)=2
        AND NOT EXISTS(SELECT FROM veo_routing.lanes WHERE owner_id IS NULL OR owner_id NOT IN ($1,$2)) ok`,owners)).ok);
    const before=report.before=await layout();
    assert(before.total===1024&&before.second===512&&before.local+before.third===512&&[0,512].includes(before.local));
    report.phase='assignment';
    const moves=await db.query(`SELECT veo_routing.assign_bucket(slot,generation,$1) generation
        FROM veo_routing.buckets WHERE owner_id IS NULL`,[THIRD_HISTORY_OWNER]);
    assert(moves.rowCount===before.local&&moves.rows.every(row=>Number(row.generation)===2));
    report.after=await layout();
    assert.deepEqual(report.after,{total:1024,local:0,second:512,third:512});
    report.phase='contact counts';
    report.contacts=await one(`WITH routes AS (
        SELECT l.id IS NOT NULL AS pinned,CASE WHEN l.id IS NOT NULL THEN l.owner_id ELSE b.owner_id END dest
        FROM public.contacts c JOIN public.pages p ON p.id=c.page_id
        LEFT JOIN veo_routing.lanes l ON l.tenant_id=p.veo_tenant_id AND l.page_id=p.id AND l.psid=c.psid
        LEFT JOIN veo_routing.buckets b ON b.slot=veo_routing.slot(p.veo_tenant_id,p.id,c.psid)
        WHERE p.veo_tenant_id IS NOT NULL)
        SELECT count(*)::int AS "total",count(*) FILTER(WHERE pinned)::int AS "pinned",
        count(*) FILTER(WHERE dest=$1)::int AS "second",count(*) FILTER(WHERE dest=$2)::int AS "third" FROM routes`,owners);
    assert(report.contacts.total===report.contacts.second+report.contacts.third);
    await db.query(apply?'COMMIT':'ROLLBACK');
    assert.deepEqual(await layout(),apply?report.after:before);
    report.phase=apply?'committed':'rolled back';
}catch(error){
    report.position=error.position;report.error=error.code||error.name;
    process.exitCode=1;
}finally{
    await db.end();
    console.log(JSON.stringify(report));
}
