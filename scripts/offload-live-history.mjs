// Verified history placement. Single-owner writes require contact placement
// and an independently restored, encrypted local backup for every group.
// No worker claims, inbound routing changes, payload clearing or table rewrites.
import assert from 'node:assert/strict';
import pg from 'pg';
import {setTimeout as sleep} from 'node:timers/promises';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {secondaryClient} from './lib/veo-second-database.mjs';
import {candidateOptions} from './lib/veo-third-database.mjs';
import {verifyShardKeyBackup} from './lib/veo-local-recovery.mjs';
import {backupHistory,readHandoffBackup} from './lib/veo-handoff-backup.mjs';
import {existsSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';
import {groupHistory,remove,parity} from './lib/veo-calendar-handoff.mjs';
import {livePick,liveLink,checkIdle,canRelieve,due,resumePick,recent,singleOwnerEnabled,
    transferReceipt,receiptHashes,transferTargets,publicationComplete} from './lib/veo-live-offload.mjs';
import {contactPick,contactResumePick,contactLink,contactParity,contactOwners,groupByContactOwner,
    captureContactRoutes,lockContactRoutes,checkContactRoutes} from './lib/veo-live-offload.mjs';
import {historyCodec,fetchSealed,SHARD_OWNER,THIRD_HISTORY_OWNER,thirdHistoryProject} from '../src/lib/veo-shard-history.mjs';
import {readStandbyCapacity,readOwnerCapacity} from '../src/lib/veo-owner-capacity.mjs';
import {fitsOwner,placementTarget} from './lib/veo-history-capacity.mjs';
import {digest} from './lib/database-migration-safety.mjs';

const [mode='preview',amount='250',rounds='1']=process.argv.slice(2);
const size=Number(amount), limit=Number(rounds), live=mode==='apply'||mode==='auto';
const env=process.env, owner=SHARD_OWNER, third=THIRD_HISTORY_OWNER;
const contactPlacement=env.VEO_CONTACT_HISTORY_PLACEMENT==='true';
thirdHistoryProject(env);
const core=maintenanceClient(), db2=secondaryClient(), db3=new pg.Client({...candidateOptions(env),query_timeout:45000});
const all=[core,db2,db3],codec=historyCodec(env),recovery=historyCodec(env,third);
const destinations=new Map([[owner,db2],[third,db3]]),connected=new Set();
let single=false;
const one=async(c,q,p)=>(await c.query(q,p)).rows[0];
const first=(q,p)=>one(core,q,p);
async function assertIdle(){
    for(const id of contactPlacement?contactOwners:[owner])assert((await first(checkIdle,[id])).ok);
}
async function assertStorageMode(){
    // The migration pins the last historical batch that may have a mirror.
    // Never let a stale scheduled configuration create another such copy.
    const {active}=await first("SELECT to_regclass('veo_routing.history_window') IS NOT NULL active");
    assert.equal(active,single);
    if(active)assert((await first(`SELECT EXISTS(SELECT FROM veo_routing.history_window WHERE singleton)
        AND (SELECT count(*) FROM veo_routing.history_slots WHERE owner_id=ANY($1::uuid[]))=1024 ok`,[contactOwners])).ok);
}
const health=async()=>(await first('SELECT public.veo_storage_status() s')).s;
const out={mode,phase:'opening',moved:0};
for(const c of all)c.on('error',()=>{out.connectionLost=true;});
const settings=`SET LOCAL lock_timeout='500ms';SET LOCAL statement_timeout='35s';SET LOCAL idle_in_transaction_session_timeout='150s';
 SET LOCAL timezone='UTC';SET LOCAL datestyle='ISO, MDY';SET LOCAL jit=off;SET LOCAL max_parallel_workers_per_gather=0;
 SET LOCAL work_mem='4MB'`;
const journal=join(env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT,'online-pending.json');
function descriptor(backup_hash,records){
    const {owner:owner_id,page:page_id,batch,tenant:tenant_id}=records[0].pointer;
    assert(contactOwners.includes(owner_id)&&records.every(({pointer:p})=>
        p.batch===batch&&p.owner===owner_id&&p.page===page_id&&p.tenant===tenant_id));
    return {batch,owner_id,page_id,tenant_id,backup_hash,rows_verified:records.length};
}
async function published(expected){
    const {rows}=await core.query(`SELECT batch,owner_id,page_id,tenant_id,backup_hash,rows_verified
        FROM veo_routing.calendar_batches WHERE batch=ANY($1::uuid[]) OR backup_hash=ANY($2::text[])`,
        [expected.map(g=>g.batch),expected.map(g=>g.backup_hash)]);
    return publicationComplete(expected,rows);
}
async function select(){
    await core.query('BEGIN;'+settings);
    // Serialize with the hourly object archiver, which acquires the same row
    // before it can stage records. Leave its token and cooldown untouched.
    assert.equal((await core.query('SELECT singleton FROM app_private.veo_event_archive_control WHERE singleton FOR UPDATE NOWAIT')).rowCount,1);
    await assertIdle();
    if(existsSync(journal)){
        assert(live);
        const hashes=receiptHashes(readFileSync(journal,'utf8'),single);
        const saved=hashes.map(h=>readHandoffBackup(h));
        const records=saved.flat();
        assert(records.length>0&&records.length<=4000);
        if(await published(saved.map((group,i)=>descriptor(hashes[i],group))))unlinkSync(journal);
        else {
            const keys=records.map(x=>JSON.parse(x.line).event_key);
            assert.equal((await core.query(contactPlacement?contactResumePick:resumePick,[keys.length,keys])).rowCount,keys.length);
            return (await core.query('SELECT event_key,page_id,tenant,fb,cleared,line FROM pg_temp.picked ORDER BY event_key COLLATE "C"')).rows;
        }
    }
    let cursor='';
    for(let step=0;step<16;step++){
        const picked=await core.query(contactPlacement?contactPick:livePick,[size,cursor]);
        if(picked.rowCount)return (await core.query('SELECT event_key,page_id,tenant,fb,cleared,line FROM pg_temp.picked ORDER BY event_key COLLATE "C"')).rows;
        const next=await first(`SELECT event_key FROM public.veo_event_inbox WHERE event_key>$1 AND status='done'
         AND last_error IS NULL AND lease_until IS NULL AND ${recent}
         ORDER BY event_key OFFSET 11999 LIMIT 1`,[cursor]);
        if(!next)return [];
        cursor=next.event_key;
        await core.query('DROP TABLE pg_temp.picked');
    }
    throw Error('Window limit');
}
async function store(c,rows,secondary){
    const id=secondary?owner:third,engine=secondary?codec:recovery;
    assert(rows.length&&(!single||rows.every(r=>r.pointer.owner===id)));
    const data=rows.map(r=>{
        const p={...r.pointer,owner:id}, k=engine.lookup(p,r.event_key);
        const body=Buffer.from(engine.seal(k,r.line),'hex');
        return {r,k,p,body};
    });
    const batches=[...new Set(data.map(x=>x.p.batch))];
    await c.query('BEGIN;'+settings);
    const state=await one(c,`SELECT (SELECT id FROM veo_messages.identity) id,pg_database_size(current_database()) bytes,
     pg_try_advisory_xact_lock(hashtextextended('veo-owner-optional-storage',0)) locked,
     NOT EXISTS(SELECT FROM pg_index WHERE NOT indisvalid OR NOT indisready) healthy`);
    assert(state.id===id&&state.locked&&state.healthy);
    const table=secondary?'veo_messages.history_all':'veo_messages.history';
    const exists=await one(c,`SELECT count(*)::int n FROM ${table} WHERE batch=ANY($1::uuid[])`,[batches]);
    assert(exists.n===0||exists.n===rows.length);
    if(!exists.n){
        assert(fitsOwner(Number(state.bytes),data.reduce((n,x)=>n+x.body.length,0),rows.length));
        // Use binary parameters to avoid hex/base64 expansion over the session pooler.
        await c.query('CREATE TEMP TABLE incoming(lookup bytea,batch uuid,sealed bytea) ON COMMIT DROP');
        for(let offset=0;offset<data.length;offset+=600){
            const part=data.slice(offset,offset+600);
            const tuples=part.map((_,i)=>'($'+(3*i+1)+',$'+(3*i+2)+',$'+(3*i+3)+')');
            await c.query({text:'INSERT INTO pg_temp.incoming VALUES '+tuples.join(','),
                values:part.flatMap(x=>[Buffer.from(x.k,'hex'),x.p.batch,x.body]),query_timeout:60000});
        }
        if(secondary){
            assert(!(await one(c,'SELECT EXISTS(SELECT FROM veo_messages.history WHERE batch=ANY($1::uuid[])) conflict',[batches])).conflict);
            await c.query(`INSERT INTO veo_messages.history_blocks(batch,bucket,items)
             SELECT batch,get_byte(lookup,0)>>3,array_agg(lookup||sealed ORDER BY lookup)
             FROM pg_temp.incoming GROUP BY 1,2`);
        }else await c.query('INSERT INTO veo_messages.history(lookup,batch,sealed) SELECT * FROM pg_temp.incoming');
    }
    assert(Number((await one(c,'select pg_database_size(current_database()) n')).n)<placementTarget);
    if(live)await c.query('COMMIT;BEGIN;'+settings);
    await c.query('LOCK TABLE '+(secondary?'veo_messages.history_blocks,veo_messages.history':'veo_messages.history')+' IN SHARE MODE');
    const saved=await c.query(`SELECT encode(lookup,'hex') k,batch,encode(sha256(sealed),'hex') proof FROM ${table} WHERE batch=ANY($1::uuid[])`,[batches]);
    assert.equal(saved.rowCount,rows.length);
    const byKey=new Map(data.map(x=>[x.k,x]));
    const retries=saved.rows.filter(x=>byKey.has(x.k)&&digest(byKey.get(x.k).body)!==x.proof);
    if(retries.length){
        const previous=await c.query(`SELECT encode(lookup,'hex') k,sealed FROM ${table} WHERE batch=ANY($1::uuid[])`,[batches]);
        for(const r of previous.rows)byKey.get(r.k).body=r.sealed;
    }
    for(const {k,batch,proof} of saved.rows){
        const x=byKey.get(k);
        assert(x&&x.p.batch===batch&&digest(x.body)===proof&&engine.open(x.p,x.r.event_key,x.body.toString('hex'))===x.r.line);
        byKey.delete(k);
    }
    assert(!byKey.size);
    if(live){
        const x=data[0];
        const body=await fetchSealed(x.p,x.k,AbortSignal.timeout(12000),secondary?env:{...env,VEO_SHARD_03_READS:'true'});
        assert(engine.open(x.p,x.r.event_key,body)===x.r.line);
    }
}
async function publish(groups,n,targets){
    out.phase='publish';
    assert(canRelieve(await health()));
    await core.query("SET LOCAL statement_timeout='18s'; SET LOCAL transaction_timeout='30s'");
    // Hold only short publication locks. No network copy or API call under these locks.
    await core.query(`LOCK TABLE public.conversation_export_jobs,veo_routing.pages,veo_routing.tickets,
        veo_routing.calendar_batches,app_private.veo_event_archives IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    await assertStorageMode();
    await assertIdle();
    if(contactPlacement){
        await core.query(lockContactRoutes);
        assert.equal((await first(checkContactRoutes,[contactOwners])).n,n);
    }
    const nums=[],batches=[];
    for(const group of groups){
        const {pointer:p,fb}=group[0];
        const {number}=await first(`INSERT INTO veo_routing.calendar_batches(batch,owner_id,page_id,tenant_id,fb_page_id,backup_hash,rows_verified)
          VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING number`,[p.batch,p.owner,p.page,p.tenant,fb,group.backup,group.length]);
        nums.push(number);batches.push(p.batch);
    }
    await core.query(`LOCK TABLE public.pages,app_private.veo_event_archive_keys,
      veo_routing.offloaded,veo_routing.messages,veo_routing.completed IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    // Link under row locks first. The new pointers are invisible until commit,
    // and the original rows still protect against concurrent webhook retries.
    assert.equal((await core.query(`SELECT 1 FROM public.veo_event_inbox i
        JOIN pg_temp.picked s USING(event_key,page_id) FOR UPDATE OF i NOWAIT`)).rowCount,n);
    out.phase='link';
    assert.equal((await core.query(contactPlacement?contactLink:liveLink,[batches])).rowCount,n);
    out.phase='publish';
    await core.query("SET LOCAL statement_timeout='5s';SET LOCAL transaction_timeout='9s';LOCK TABLE public.veo_event_inbox,app_private.veo_calendar_messages_compact IN SHARE ROW EXCLUSIVE MODE NOWAIT");
    out.phase='remove';
    assert.equal((await core.query(remove,[nums])).rowCount,n);
    out.phase='parity';
    assert.equal((await first(contactPlacement?contactParity:parity,[nums])).n,n);
    assert.equal((await first(`SELECT count(*)::int n FROM pg_temp.picked s WHERE veo_routing.calendar_replay(s.event_key)`)).n,n);
    out.phase='commit';
    if(contactPlacement)assert(!out.connectionLost);
    await core.query(live?'COMMIT':'ROLLBACK');
    await Promise.all(targets.map(([id])=>destinations.get(id).query('ROLLBACK')));
    assert.equal(await published(groups.map(g=>descriptor(g.backup,g))),live);
    if(live)out.moved+=n;
}
try {
    assert(['auto','apply','preview'].includes(mode)&&process.argv.length<=5&&Number.isInteger(size)&&size>0&&size<=4000&&Number.isInteger(limit)&&limit>=1&&limit<=60);
    single=singleOwnerEnabled(env);
    if(single)out.singleOwner=true;
    assert(env.VEO_SHARD_02_READS==='true'&&env.VEO_CONVERSATION_ROUTING==='false');
    if(contactPlacement)assert(env.VEO_SHARD_03_READS==='true');
    await core.connect();
    assert((await first("SELECT pg_try_advisory_lock(hashtext('veo-online-history')) ok")).ok);
    await assertStorageMode();
    if(existsSync(journal))receiptHashes(readFileSync(journal,'utf8'),single);
    for(let i=0;i<(live?limit:1);i++){
        out.phase='health';
        const s=await health();
        if(mode==='auto'&&!due(s)&&!existsSync(journal)){out.phase=canRelieve(s)?'below threshold':'resource pause';break;}
        assert(canRelieve(s));
        if(mode==='auto'&&!s.optional_work_paused&&!existsSync(journal)){
            const window=await first(`SELECT next_check<=clock_timestamp()+interval '3 minutes' imminent
                FROM veo_uptime.checks WHERE task='event-archives'`);
            if(window?.imminent){out.phase='archive window';break;}
        }
        if(!i){
            if(mode==='auto'&&!existsSync(journal)&&!(await first(`SELECT EXISTS(SELECT FROM public.veo_event_inbox
               WHERE status='done' AND last_error IS NULL AND lease_until IS NULL AND ${recent}) ok`)).ok){
                out.phase='caught up';break;
            }
            verifyShardKeyBackup(Buffer.from(env.VEO_SHARD_03_DATA_KEY,'base64url'),third);
        }
        out.phase='select';
        const rows=await select();
        if(!rows.length){await core.query('ROLLBACK');out.phase='caught up';break;}
        out.phase='backup';out.batch=rows.length;
        let groups;
        if(contactPlacement){
            out.phase='contact placement';
            await core.query(captureContactRoutes,[contactOwners]);
            await core.query('ALTER TABLE pg_temp.history_routes ADD PRIMARY KEY(event_key);ANALYZE pg_temp.history_routes');
            const placements=await core.query('SELECT event_key,owner_id FROM pg_temp.history_routes');
            groups=groupByContactOwner(rows,placements.rows,codec,recovery);
        }else groups=groupHistory(rows,codec);
        const targets=transferTargets(rows,single);
        out.phase='destination capacity';
        await Promise.all(targets.map(async([id])=>{
            const h=await (id===owner?readOwnerCapacity():readStandbyCapacity());
            assert(h.disk_available_bytes>900000000&&h.database_bytes<placementTarget);
            if(!connected.has(id)){
                await destinations.get(id).connect();
                connected.add(id);
            }
        }));
        out.phase='backup';
        for(const group of groups){
            const records=group.map(({pointer,line})=>({pointer,line}));
            const {hash,restored}=backupHistory(records);
            assert.deepEqual(restored,records);
            group.backup=hash;
        }
        await core.query('ALTER TABLE pg_temp.picked ADD PRIMARY KEY(event_key);CREATE UNIQUE INDEX ON pg_temp.picked(page_id,message_id);ANALYZE pg_temp.picked');
        const restored=await first(`SELECT count(*)::int n FROM pg_temp.picked s JOIN unnest($1::text[]) proof
          ON encode(sha256(convert_to(s.line,'UTF8')),'hex')=proof CROSS JOIN LATERAL
          json_populate_record(NULL::public.veo_event_inbox,s.line::json) r WHERE row_to_json(r)::text=s.line`,[rows.map(r=>digest(r.line))]);
        assert.equal(restored.n,rows.length);
        if(live){
            const receipt=transferReceipt(groups.map(g=>g.backup),single);
            if(!existsSync(journal))writeFileSync(journal,receipt,{flag:'wx',flush:true});
            assert.equal(readFileSync(journal,'utf8'),receipt);
        }
        out.phase='verify owners';
        await Promise.all(targets.map(([id,list])=>store(destinations.get(id),list,id===owner)));
        if(single){
            out.phase='recheck recovery';
            for(const group of groups)assert.deepEqual(readHandoffBackup(group.backup),
                group.map(({pointer,line})=>({pointer,line})));
            if(live)assert.equal(readFileSync(journal,'utf8'),transferReceipt(groups.map(g=>g.backup),single));
            out.owners=contactOwners.map(id=>targets.find(([dest])=>dest===id)?.[1].length??0);
        }
        for(let attempt=0;;attempt++){
            await core.query('SAVEPOINT publication');
            try{await publish(groups,rows.length,targets);break;}
            catch(e){
                if(e.code!=='55P03'||out.phase!=='publish'||attempt>=3)throw e;
                await core.query('ROLLBACK TO publication; RELEASE publication');
                await sleep(1500*(attempt+1));
            }
        }
        if(live)unlinkSync(journal);
        out.phase=live?'committed':'preview';
        out.bytes=(await health()).database_bytes;
        console.log(JSON.stringify(out));
        if(i+1<limit)await sleep(1100);
    }
    if(!['committed','preview'].includes(out.phase))console.log(JSON.stringify(out));
}catch(e){
    console.error(JSON.stringify({...out,error:e.code||e.name,line:e.stack?.match(/offload-live-history.mjs:(\d+)/)?.[1],position:e.position,routine:e.routine}));
    process.exitCode=1;
} finally {await Promise.allSettled(all.map(c=>c.end()));}
