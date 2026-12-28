import {test} from 'vitest';
import assert from 'node:assert/strict';
import {canRelieve,due,livePick,resumePick,liveLink,checkIdle,singleOwnerEnabled,transferTargets,
    transferReceipt,receiptHashes,publicationComplete} from './lib/veo-live-offload.mjs';
import {fitsOwner} from './lib/veo-history-capacity.mjs';
import {contactOwners,groupByContactOwner,captureContactRoutes,lockContactRoutes,checkContactRoutes,
    contactPick,contactResumePick,contactLink,contactParity} from './lib/veo-live-offload.mjs';
import {groupHistory} from './lib/veo-calendar-handoff.mjs';
import {withPlacement,expectedHistory} from './lib/veo-history-directory.mjs';
import {matchingHistoryBatches} from './lib/veo-headroom.mjs';
import {PGlite} from '@electric-sql/pglite';

test('inventory accepts legacy, mirrored, split and new owner-only batches and flags orphan copies',()=>{
    const [second,third]=contactOwners;
    const defaults={n:5,last_number:4,recent:true,split:false,owner_id:second};
    const sources=[
        {batch:'a',number:1,recent:false},
        {batch:'b',number:2},
        {batch:'c',number:3,split:true,second_count:2,third_count:3},
        {batch:'d',number:4,split:true,second_count:0,third_count:5},
        {batch:'e',number:5,owner_id:third},
        {batch:'f',number:6}
    ].map(row=>withPlacement({...defaults,...row}));
    const two=expectedHistory(sources,'second_count'),three=expectedHistory(sources,'third_count');
    assert(matchingHistoryBatches(two,[{batch:'a',n:5},{batch:'b',n:5},{batch:'c',n:2},{batch:'f',n:5}]));
    assert(matchingHistoryBatches(three,[{batch:'b',n:5},{batch:'c',n:3},{batch:'d',n:5},{batch:'e',n:5}]));
    assert(!matchingHistoryBatches(two,[...two,{batch:'d',n:5}]));
    assert(!matchingHistoryBatches(three,three.slice(1)));
    assert.throws(()=>withPlacement({...sources[2],third_count:4}));
});

test('requires explicit single-owner placement and both readers before opening a transfer',()=>{
    const enabled={VEO_SINGLE_OWNER_HISTORY:'true',VEO_CONTACT_HISTORY_PLACEMENT:'true',
        VEO_SHARD_02_READS:'true',VEO_SHARD_03_READS:'true',VEO_CONVERSATION_ROUTING:'false'};
    assert(!singleOwnerEnabled({}));
    assert(!singleOwnerEnabled({...enabled,VEO_SINGLE_OWNER_HISTORY:'false'}));
    assert(singleOwnerEnabled(enabled));
    for(const flag of Object.keys(enabled))assert.throws(()=>singleOwnerEnabled({...enabled,[flag]:'invalid'}));
    assert.throws(()=>singleOwnerEnabled({...enabled,VEO_CONTACT_HISTORY_PLACEMENT:'false'}));
});

test('writes each contact to one designated host, skipping hosts without assigned rows',()=>{
    const [second,third]=contactOwners;
    const rows=[third,second,third,third].map((owner,i)=>({event_key:String(i),pointer:{owner,batch:owner}}));
    assert.deepEqual(transferTargets(rows,true),[[second,[rows[1]]],[third,[rows[0],rows[2],rows[3]]]]);
    assert.deepEqual(transferTargets(rows.slice(2),true),[[third,rows.slice(2)]]);
    assert.deepEqual(transferTargets(rows,false),[[second,rows],[third,rows]]);
    assert.throws(()=>transferTargets([],true));
    assert.throws(()=>transferTargets([...rows,rows[0]],true));
    assert.throws(()=>transferTargets([...rows,{event_key:'4',pointer:{owner:'unknown',batch:'x'}}],true));
    assert.throws(()=>transferTargets([...rows,{event_key:'4',pointer:{owner:third,batch:second}}],true));
});

test('never crosses storage modes or silently ignores damaged journal receipts',()=>{
    const hashes=['a'.repeat(64),'b'.repeat(64)];
    assert.equal(transferReceipt(hashes,false),JSON.stringify(hashes));
    for(const single of [false,true]){
        const text=transferReceipt(hashes,single);
        assert.deepEqual(receiptHashes(text,single),hashes);
        assert.throws(()=>receiptHashes(text,!single));
        assert.throws(()=>receiptHashes(text.slice(0,-1),single));
        for(const bad of [[],['incorrect'],[hashes[0],hashes[0]]])assert.throws(()=>transferReceipt(bad,single));
    }
    assert.throws(()=>receiptHashes(transferReceipt(hashes,true).replace('"version":1','"version":2'),true));
});

test('only clears an interrupted journal after exact publication, including destination and row count',()=>{
    const expected=contactOwners.map((id,i)=>({batch:'b'+i,owner_id:id,page_id:'p',tenant_id:'t',
        backup_hash:'h'+i,rows_verified:3}));
    assert.equal(publicationComplete(expected,[]),false);
    assert(publicationComplete(expected,[...expected].reverse()));
    assert.throws(()=>publicationComplete(expected,[expected[0]]));
    for(const key of Object.keys(expected[0])){
        const bad=[{...expected[0],[key]:'other'},expected[1]];
        assert.throws(()=>publicationComplete(expected,bad));
    }
    assert.throws(()=>publicationComplete(expected,[{...expected[0],rows_verified:2},{...expected[1],rows_verified:4}]));
});

test('splits a Page by destination, preserving DB2 defaults and deterministic restart pointers',()=>{
    const rows=['a','a','b','a'].map((page,i)=>({page_id:page,tenant:'t',fb:page,event_key:String(i),line:String(i)}));
    const assignments=rows.map((row,i)=>({event_key:row.event_key,owner_id:contactOwners[i%2]}));
    const codec=id=>({lookup:p=>{assert.equal(p.owner,id);return p.batch;}});
    const codecs=contactOwners.map(codec);
    const group=placements=>groupByContactOwner(rows,placements,...codecs);
    const groups=group(assignments);
    assert.deepEqual(groups.map(g=>g.length),[1,1,2]);
    const ids=rows.map(r=>r.pointer.batch);
    assert.equal(new Set(ids).size,3);
    group([...assignments].reverse());
    assert.deepEqual(rows.map(r=>r.pointer.batch),ids);
    groupHistory(rows,codecs[0]);
    assert(rows.every(r=>r.pointer.owner===contactOwners[0]));
    assert.equal(ids[2],rows[2].pointer.batch);
    for(const owner_id of [null,'unknown']) assert.throws(()=>group([{event_key:'0',owner_id},...assignments.slice(1)]));
    assert.throws(()=>group(assignments.slice(1)));
    assert.throws(()=>group([assignments[1],...assignments.slice(1)]));
    for(const sql of [contactPick,contactResumePick])assert(sql.includes('veo_calendar_unpack_psid(c.client_psid) peer'));
    assert(contactLink.includes('b.owner_id=hr.owner_id')&&contactLink.includes('veo_calendar_unpack_psid(c.client_psid)=s.peer'));
    assert(contactParity.includes("hr.owner_id::text=r.route->>'owner'"));
});

test('uses the pinned lane and fences stale, unmapped and unavailable placements',async()=>{
    const db=await PGlite.create(),[second,third]=contactOwners;
    try{
        await db.exec(`BEGIN;
        CREATE SCHEMA veo_routing;
        CREATE TABLE veo_routing.destinations(id uuid PRIMARY KEY,accepting boolean);
        CREATE TABLE veo_routing.lanes(id int,page_id text,tenant_id text,psid text,owner_id uuid);
        CREATE TABLE veo_routing.buckets(slot int PRIMARY KEY,generation bigint,owner_id uuid);
        CREATE FUNCTION veo_routing.slot(text,text,text) RETURNS int LANGUAGE sql AS $$SELECT $3::int$$;
        CREATE TEMP TABLE picked(event_key text,tenant text,page_id text,peer text);
        INSERT INTO veo_routing.destinations VALUES ('${second}',false),('${third}',false);
        INSERT INTO veo_routing.buckets VALUES(1,1,'${second}'),(2,1,'${third}'),(3,1,'${third}');
        INSERT INTO veo_routing.lanes VALUES(4,'p','t','3','${second}');
        INSERT INTO picked VALUES ('a','t','p','1'),('b','t','p','2'),('c','t','p','3');`);
        await db.query(captureContactRoutes,[contactOwners]);
        assert.deepEqual((await db.query('SELECT owner_id FROM history_routes ORDER BY event_key')).rows.map(r=>r.owner_id),[second,third,second]);
        await db.exec(lockContactRoutes);
        const count=async()=>(await db.query(checkContactRoutes,[contactOwners])).rows[0].n;
        assert.equal(await count(),3);
        for(const change of [
            'UPDATE veo_routing.buckets SET generation=2 WHERE slot=2',
            'UPDATE veo_routing.buckets SET owner_id=NULL WHERE slot=3',
            'UPDATE veo_routing.lanes SET owner_id=NULL',
            'DELETE FROM veo_routing.lanes',
            'DELETE FROM veo_routing.buckets WHERE slot=2',
            'DELETE FROM veo_routing.destinations',
            "UPDATE veo_routing.lanes SET tenant_id='other'",
            "UPDATE picked SET peer=NULL WHERE event_key='a'",
            `UPDATE veo_routing.buckets SET owner_id='${second}' WHERE slot=2`]){
            await db.exec('SAVEPOINT change;'+change);
            assert((await count())<3,change);
            await db.exec('ROLLBACK TO change;RELEASE change');
        }
        await db.exec('ROLLBACK');
    } finally {await db.close();}
},120000);

const healthy={maintenance_healthy:true,metrics_fresh:true,resource_metrics_fresh:true,resource_pressure:false,
    database_bytes:330000000,disk_available_bytes:1.2e9,resources:{memory_available_bytes:135e6,load_5m:0.75}};
test('starts before the bulk threshold and continues when optional imports stop',()=>{
    assert(!due({...healthy,database_bytes:329999999}));
    assert(due({...healthy,database_bytes:300000000,growth:{core:{week_at_risk:true}}}));
    assert(!due({...healthy,database_bytes:299999999,growth:{core:{week_at_risk:true}}}));
    for(const database_bytes of [330000000,350000000,400000000,495031987])
        assert(due({...healthy,database_bytes,optional_work_paused:true}));
});
test('independent health controls remain mandatory during a capacity incident',()=>{
    for(const patch of [{maintenance_healthy:false},{metrics_fresh:false},{resource_metrics_fresh:false},
        {resource_pressure:true},{disk_available_bytes:900000000},{resources:{}},{database_bytes:null}])
        assert(!canRelieve({...healthy,...patch}));
    assert(!fitsOwner(349000000,1e6,1000));
    assert(fitsOwner(237000000,1e6,1000));
});
test('normal and interrupted transfers must requalify the exact sources during publication',()=>{
    for(const sql of [livePick,resumePick,liveLink]){
        for(const text of ["i.status='done'",'i.last_error IS NULL','i.lease_until IS NULL','app_private.veo_archive_age_ok(i)',
            "i.occurred_at<statement_timestamp()-interval '7 days'","i.received_at>=statement_timestamp()-interval '7 days'"])
            assert(sql.includes(text),text);
    }
    assert(resumePick.includes('event_key=ANY($2::text[])'));
    assert(liveLink.includes('row_to_json(i)::text=s.line'));
    assert(liveLink.includes('veo_event_archive_keys'));
    assert(checkIdle.includes('conversation_export_jobs'));
    assert(checkIdle.includes('lease_until>clock_timestamp()'));
    assert(checkIdle.includes("state='staged'"));
    assert(checkIdle.includes("command='SELECT veo_uptime.tick();'"));
});
