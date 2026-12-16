import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {verifyDeployment} from './verify-veo-vercel.mjs';
import {maintenanceClient,storageJob} from './lib/veo-paused-maintenance.mjs';
import {secondaryClient} from './lib/veo-second-database.mjs';
import {checkHost,historyHost} from './lib/veo-history-capacity.mjs';
import {SHARD_OWNER,fetchSealed} from '../src/lib/veo-shard-history.mjs';
import {recovery,definition,pack,one,readers,reverse,prove,nextGroup,vacuumHistory,sha} from './lib/packed-owner.mjs';

const db=secondaryClient(), core=maintenanceClient(), report={phase:'restore',committed:0};
for(const c of [core,db])c.on('error',()=>{report.disconnected=true});
const sizes=()=>one(db,`SELECT pg_database_size(current_database())::int bytes,
    pg_total_relation_size('veo_messages.history')::int original,
    pg_total_relation_size(to_regclass('veo_messages.history_blocks'))::int blocks`);
async function capacity(){
    report.phase='host';
    for(let i=0;i<=15;i++){
        if(checkHost(await historyHost(true))){
            const state=await verifyDeployment();
            assert(state.paused && state.metadataReady && !report.disconnected);
            return;
        }
        if(i===15)throw Error('Capacity');
        console.log('Waiting for owner capacity');
        await sleep(20000);
    }
}
async function routing(directory){
    report.phase='directory';
    await core.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='12s'; SET LOCAL jit=off");
    const idle=await one(core,`SELECT NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
        AND NOT EXISTS(SELECT FROM public.veo_event_inbox WHERE status<>'done')
        AND NOT EXISTS(SELECT FROM cron.job WHERE active AND (${storageJob}) IS NOT TRUE)
        AND NOT EXISTS(SELECT FROM public.veo_background_job_leases WHERE leased_until>now())
        AND NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE status IN ('running','queued')) ready`);
    assert(idle.ready);
    for(const name of ['history','lanes','calendar_batches','offloaded']){
        const data=(await core.query('SELECT t::text AS row FROM veo_routing.'+name+' t ORDER BY t::text')).rows;
        assert(JSON.stringify(data)===JSON.stringify(directory[name]));
    }
    await core.query('ROLLBACK');
}
async function locked(version){
    report.phase='lock';
    await db.query(`BEGIN; LOCK TABLE veo_messages.history IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    const state=await one(db,`SELECT (SELECT id FROM veo_messages.identity)=$1
        AND NOT EXISTS(SELECT FROM veo_messages.inbox)
        AND NOT EXISTS(SELECT FROM pg_index WHERE NOT indisvalid OR NOT indisready)
        AND NOT EXISTS(SELECT FROM pg_replication_slots WHERE database=current_database())
        AND pg_try_advisory_xact_lock(hashtextextended('veo-owner-optional-storage',0))
        AND (SELECT count(*) FROM pg_trigger WHERE tgrelid='veo_messages.history'::regclass
              AND tgname IN ('history_size','history_admission') AND tgenabled='O')=2 ready,
        to_regclass('veo_messages.history_blocks') IS NOT NULL packed,
        obj_description(to_regclass('veo_messages.history_blocks'),'pg_class') stamp`,[SHARD_OWNER]);
    assert(state.ready);
    if(state.packed){
        assert(state.stamp===version);
        await db.query('LOCK TABLE veo_messages.history_blocks IN SHARE ROW EXCLUSIVE MODE NOWAIT');
    }else{
        report.phase='signatures';
        assert((await one(db,`SELECT md5((SELECT prosrc FROM pg_proc WHERE oid='public.veo_read_sealed_event(uuid,uuid,text)'::regprocedure))='8c64fcb73e2422aaccb61b48101de11f'
            AND md5((SELECT prosrc FROM pg_proc WHERE oid='public.veo_read_sealed_batch(uuid,jsonb)'::regprocedure))='3089e633afae72aff9b3d5c81edcf2ab' ok`)).ok);
        assert(/^[a-f0-9]{64}$/.test(version));
        report.phase='install';
        await db.query(definition+"\nCOMMENT ON TABLE veo_messages.history_blocks IS '"+version+"'");
    }
    assert((await one(db,`SELECT EXISTS(SELECT FROM pg_trigger WHERE tgrelid='veo_messages.history'::regclass
        AND tgname='immutable_history' AND tgenabled='O') AND NOT EXISTS(
        SELECT FROM pg_proc p WHERE p.oid IN ('public.veo_read_sealed_event(uuid,uuid,text)'::regprocedure,
        'public.veo_read_sealed_batch(uuid,jsonb)'::regprocedure) AND
        (NOT p.prosecdef OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE'))) ok`)).ok);
}
async function inventory(manifest){
    report.phase='inventory';
    const rows=(await db.query(`SELECT batch,count(*)::int n,max((ctid::text::point)[0]) hi
        FROM veo_messages.history GROUP BY batch UNION ALL
        SELECT batch,sum(cardinality(items))::int,NULL FROM veo_messages.history_blocks GROUP BY batch
        ORDER BY hi DESC NULLS LAST`)).rows;
    assert(rows.length===manifest.length && new Set(rows.map(r=>r.batch)).size===manifest.length);
    const groups=rows.map(r=>manifest.find(g=>g.batch===r.batch && g.n===r.n));
    assert(groups.every(Boolean));
    report.remaining=rows.filter(r=>r.hi!==null).length;
    return groups.slice(0,report.remaining);
}
try{
    const {dir,version:backup,manifest,directory,batch}=recovery();
    const version=sha(backup+[import.meta.url,new URL('./lib/packed-owner.mjs',import.meta.url)]
        .map(url=>readFileSync(new URL(url),'utf8').replaceAll('\r','')).join('\n'));
    const proof=JSON.parse(readFileSync(join(dir,'restore-proof.json')));
    assert(proof.version===backup && proof.passed && proof.verified===398394 && proof.reversed===8);
    const mode=process.argv[2]||'trial';
    const trial=mode==='trial',pilotOnly=mode==='--pilot='+version;
    assert(process.argv.length<=3 && (trial || pilotOnly || mode==='--finish='+version));
    if(!trial){
        const space=JSON.parse(readFileSync(join(dir,'space-proof.json')));
        assert(space.version===backup && space.phase==='complete' && space.verified===398394 &&
            space.reclaimed>38763454 && space.peak+13000000<350000000);
        const receipt=JSON.parse(readFileSync(join(dir,'trial-proof.json')));
        assert(receipt.version===version && receipt.phase==='rolled-back' && Date.now()-receipt.at<86400000);
        if(!pilotOnly)assert(JSON.parse(readFileSync(join(dir,'pilot-proof.json'))).version===version);
        for(const g of manifest)batch(g);
    }
    await capacity();
    await Promise.all([db.connect(),core.connect()]);
    await db.query(`SET jit=off;SET work_mem='2MB';SET maintenance_work_mem='6MB';SET max_parallel_workers_per_gather=0;
        SET max_parallel_maintenance_workers=0;SET lock_timeout='500ms';SET statement_timeout='24s';SET idle_in_transaction_session_timeout='45s'`);
    for(const [c,name] of [[core,'veo-heavy-background-capacity'],[db,'veo-pack-db2']]){
        assert((await one(c,'SELECT pg_try_advisory_lock(hashtextextended($1,0)) ok',[name])).ok);
    }
    await routing(directory);
    report.start=await sizes();
    assert(report.start.bytes<320000000);
    await locked(version);
    let groups=await inventory(manifest);
    const pilot=manifest.find(g=>g.n===7);
    assert(pilot && manifest.filter(g=>g.n===7).length===1);
    async function api(g){
        report.phase='reader-api';
        const sample=batch(g)[0];
        const value=await fetchSealed({owner:SHARD_OWNER,batch:g.batch},sample.id,AbortSignal.timeout(10000));
        assert(value===Buffer.from(sample.body,'base64').toString('hex'));
    }
    if(trial || pilotOnly){
        const other=groups.find(g=>g!==pilot)??manifest.find(g=>g!==pilot),rows=batch(pilot);
        assert(other);
        report.phase='pack';
        if(groups.includes(pilot))await pack(db,pilot);
        else await prove(db,pilot,'packed');
        report.phase='read';
        await readers(db,pilot,rows,{...batch(other)[0],batch:other.batch});
        if(trial){
            report.phase='reverse';
            await reverse(db,pilot);
            await prove(db,pilot,'normal');
            await db.query('ROLLBACK');
            await prove(db,pilot,groups.includes(pilot)?'normal':'packed');
            report.after=await sizes();
            assert((report.start.blocks===null)===(report.after.blocks===null));
            report.phase='rolled-back';
            writeFileSync(join(dir,'trial-proof.json'),JSON.stringify({version,at:Date.now(),...report}));
            console.log('Rehearsal version',version);
        }else{
            assert((await verifyDeployment()).paused);
            await db.query('COMMIT');
            report.committed=groups.includes(pilot)?pilot.n:0;
            await prove(db,pilot,'packed');
            await api(pilot);
            await api(other);
            report.after=await sizes();
            report.phase='pilot-confirmed';
            writeFileSync(join(dir,'pilot-proof.json'),JSON.stringify({version,...report}));
        }
    }else{
        assert(!groups.includes(pilot));
        await prove(db,pilot,'packed');
        report.peak=report.start.bytes;
        while(groups.length){
            const {group,count}=nextGroup(groups,(await sizes()).bytes);
            for(const g of group){
                report.phase='pack';
                await pack(db,g);
                report.phase='read';
                await readers(db,g,batch(g),{...batch(pilot)[0],batch:pilot.batch});
            }
            const size=await sizes();
            report.peak=Math.max(report.peak,size.bytes);
            assert(size.bytes<350000000 && (await verifyDeployment()).paused);
            await db.query('COMMIT');
            report.committed+=count;
            await api(group[0]);
            report.phase='reclaim';
            await db.query(vacuumHistory);
            report.after=await sizes();
            console.log(JSON.stringify({committed:report.committed,peak:report.peak,...report.after}));
            await capacity();
            await routing(directory);
            await locked(version);
            const next=await inventory(manifest);
            assert(next.length===groups.length-group.length);
            groups=next;
        }
        report.phase='audit';
        for(const g of manifest)await prove(db,g,'packed');
        assert((await one(db,'SELECT NOT EXISTS(SELECT FROM veo_messages.history) ok')).ok);
        if((await sizes()).original>1000000){
            await db.query('REINDEX TABLE veo_messages.history');
        }
        await db.query('COMMIT');
        await routing(directory);
        await api(pilot);
        report.after=await sizes();
        report.phase='verified';
        writeFileSync(join(dir,'packed-proof.json'),JSON.stringify({version,...report}));
    }
}catch(e){
    report.error=e.code||e.name;
    report.line=e.stack?.match(/pack-veo-owner\.mjs:(\d+)/)?.[1];
    report.lib=e.stack?.match(/packed-owner\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
}finally{
    // Closing also aborts an open transaction if preflight or a query failed.
    await Promise.allSettled([db.end(),core.end()]);
    console.log(JSON.stringify(report));
}
