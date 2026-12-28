import assert from 'node:assert/strict';
import {pick,link,idle,groupHistory,parity} from './veo-calendar-handoff.mjs';
import {SHARD_OWNER,THIRD_HISTORY_OWNER} from '../../src/lib/veo-shard-history.mjs';
import {storageJob} from './veo-paused-maintenance.mjs';

// Keep the paused transfer's identity, reconstruction and replay checks. For
// online batches re-check the installed age rule while holding the source lock.
function replaceOnce(source,pattern,next){
    const pieces=source.split(pattern);
    if(pieces.length!==2)throw Error('Review the changed handoff SQL');
    return pieces.join(next);
}
const age="received_at<now()-interval '7 days' AND occurred_at<now()-interval '7 days'";
// Ineligible recent customer messages must not consume the scan window.
export const recent=`received_at<now()-interval '6 hours' AND occurred_at<now()-interval '6 hours'
    AND (received_at<now()-interval '7 days' OR (attempts=0 AND conversation_key IS NULL
    AND payload#>>'{entry,0,messaging,0,message,is_echo}'='true'
    AND payload#>>'{entry,0,messaging,0,message,app_id}' IS NOT NULL))`;
const approved="(i.occurred_at<statement_timestamp()-interval '7 days' OR i.received_at>=statement_timestamp()-interval '7 days') AND app_private.veo_archive_age_ok(i)";
export const livePick=replaceOnce(replaceOnce(pick,age,recent),
    "i.received_at<now()-interval '7 days'\n AND i.occurred_at<now()-interval '7 days'",approved);
export const liveLink=replaceOnce(link,'AND row_to_json(i)::text=s.line','AND '+approved+' AND row_to_json(i)::text=s.line');
export const liveIdle=replaceOnce(idle,storageJob,`(${storageJob}) OR (jobname='veo-storage-watch-v1'
    AND command='SELECT veo_uptime.tick();' AND schedule='* * * * *' AND username=current_user AND database=current_database())`);
export const resumePick=replaceOnce(livePick,'event_key>$2','event_key=ANY($2::text[])');

// Read the compact calendar identity even for legacy rows whose payload is empty.
// Retain the exact selection inside the Core transaction, never in an audit log.
export const contactPick=replaceOnce(livePick,'p.fb_page_id fb,c.message_id,',
    'p.fb_page_id fb,c.message_id,app_private.veo_calendar_unpack_psid(c.client_psid) peer,');
export const contactResumePick=replaceOnce(contactPick,'event_key>$2','event_key=ANY($2::text[])');
export const contactOwners=[SHARD_OWNER,THIRD_HISTORY_OWNER];
const routes=`SELECT s.event_key,b.slot,b.generation,b.owner_id bucket_owner,l.id lane_id,
 CASE WHEN l.id IS NULL THEN b.owner_id ELSE l.owner_id END owner_id
 FROM pg_temp.picked s
 JOIN veo_routing.buckets b ON b.slot=veo_routing.slot(s.tenant,s.page_id,s.peer)
 LEFT JOIN veo_routing.lanes l ON l.page_id=s.page_id AND l.psid=s.peer
 WHERE nullif(btrim(s.peer),'') IS NOT NULL AND b.owner_id=ANY($1::uuid[])
 AND (l.id IS NULL OR (l.tenant_id=s.tenant AND l.owner_id=ANY($1::uuid[])))
 AND (SELECT count(*) FROM veo_routing.destinations WHERE id=ANY($1::uuid[]) AND NOT accepting)=2`;
export const captureContactRoutes=`CREATE TEMP TABLE history_routes ON COMMIT DROP AS ${routes}`;
export const lockContactRoutes='LOCK TABLE veo_routing.destinations,veo_routing.buckets,veo_routing.lanes IN SHARE MODE NOWAIT';
export const checkContactRoutes=`SELECT count(*)::int n FROM (${routes}) fresh
 JOIN pg_temp.history_routes r ON r.event_key=fresh.event_key AND r.owner_id=fresh.owner_id
 AND r.slot=fresh.slot AND r.generation=fresh.generation AND r.bucket_owner=fresh.bucket_owner
 AND r.lane_id IS NOT DISTINCT FROM fresh.lane_id`;
export const contactLink=replaceOnce(replaceOnce(liveLink,
    'JOIN veo_routing.calendar_batches b ON b.page_id=s.page_id',
    'JOIN pg_temp.history_routes hr ON hr.event_key=s.event_key JOIN veo_routing.calendar_batches b ON b.page_id=s.page_id AND b.tenant_id=s.tenant AND b.owner_id=hr.owner_id'),
    'AND c.history_number IS NULL','AND app_private.veo_calendar_unpack_psid(c.client_psid)=s.peer AND c.history_number IS NULL');
export const contactParity=parity+` AND r.psid=s.peer AND EXISTS(SELECT FROM pg_temp.history_routes hr
 WHERE hr.event_key=s.event_key AND hr.owner_id::text=r.route->>'owner')`;
export function groupByContactOwner(rows,placements,db2,db3){
    const mapped=new Map(placements.map(r=>[r.event_key,r.owner_id]));
    assert(placements.length===mapped.size && mapped.size===rows.length);
    const grouped=[[],[]];
    for(const row of rows){
        const index=contactOwners.indexOf(mapped.get(row.event_key));
        assert(index>=0 && mapped.delete(row.event_key));
        grouped[index].push(row);
    }
    return grouped.flatMap((list,i)=>groupHistory(list,i===0?db2:db3,contactOwners[i]));
}

// Mirrored transfers use the original array receipt. A different journal shape
// makes interrupted single-copy transfers impossible to resume in mirror mode.
export function singleOwnerEnabled(env){
    assert([undefined,'true','false'].includes(env.VEO_SINGLE_OWNER_HISTORY));
    if(env.VEO_SINGLE_OWNER_HISTORY!=='true')return false;
    assert(env.VEO_CONTACT_HISTORY_PLACEMENT==='true' && env.VEO_SHARD_02_READS==='true'
        && env.VEO_SHARD_03_READS==='true' && env.VEO_CONVERSATION_ROUTING==='false');
    return true;
}
export function transferReceipt(hashes,single){
    assert(Array.isArray(hashes)&&hashes.length>0&&hashes.length<=4000);
    assert(new Set(hashes).size===hashes.length&&hashes.every(h=>typeof h==='string'&&/^[a-f0-9]{64}$/.test(h)));
    return JSON.stringify(single?{version:1,mode:'single-owner',hashes}:hashes);
}
export function receiptHashes(text,single){
    const saved=JSON.parse(text),hashes=single?saved?.hashes:saved;
    assert.equal(transferReceipt(hashes,single),text);
    return hashes;
}
export function transferTargets(rows,single){
    assert(rows.length>0);
    const keys=new Set(),batches=new Map(),targets=new Map(contactOwners.map(id=>[id,[]]));
    for(const row of rows){
        const {owner,batch}=row.pointer;
        assert(targets.has(owner)&&batch&&row.event_key&&!keys.has(row.event_key));
        assert(!batches.has(batch)||batches.get(batch)===owner);
        keys.add(row.event_key);
        batches.set(batch,owner);
        targets.get(owner).push(row);
    }
    if(!single)return contactOwners.map(id=>[id,rows]);
    return [...targets].filter(([,items])=>items.length);
}
// Empty means retry. Any partially-published or inconsistent directory must
// block the worker with the journal intact, even if the total count matches.
export function publicationComplete(expected,published){
    assert(expected.length&&new Set(expected.map(x=>x.backup_hash)).size===expected.length);
    if(!published.length)return false;
    assert.equal(expected.length,published.length);
    const byHash=new Map(published.map(x=>[x.backup_hash,x]));
    for(const item of expected)assert.deepEqual(byHash.get(item.backup_hash),item);
    return true;
}
export const checkIdle=`SELECT (${liveIdle}) AND NOT EXISTS(SELECT FROM app_private.veo_event_archive_control
    WHERE lease_until>clock_timestamp()) AND NOT EXISTS(SELECT FROM pg_index WHERE NOT indisvalid OR NOT indisready)
    AND EXISTS(SELECT FROM pg_trigger WHERE tgrelid='public.veo_event_inbox'::regclass AND tgname='require_route' AND tgenabled='O') ok`;

export function canRelieve(s){
    return s?.maintenance_healthy===true && s.metrics_fresh===true && s.resource_metrics_fresh===true &&
        s.resource_pressure===false && s.disk_available_bytes>900000000 &&
        s.resources?.memory_available_bytes>=110*1048576 && s.resources?.load_5m<1.25 &&
        Number.isSafeInteger(s.database_bytes) && s.database_bytes>0;
}
export function due(s) {
    return canRelieve(s) && (s.database_bytes>=330000000 ||
        (s.database_bytes>=300000000 && s.growth?.core?.week_at_risk===true));
}
