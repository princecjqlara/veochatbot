import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { maintenanceClient, beginMaintenance } from './lib/veo-paused-maintenance.mjs';
import { secondaryClient } from './lib/veo-second-database.mjs';
import { schemaMigrationPlan,digest } from './lib/database-migration-safety.mjs';
import { RESTORED_PROJECT } from './lib/veo-restored-baseline.mjs';
import { SHARD_OWNER,SHARD_PROJECT } from '../src/lib/veo-shard-history.mjs';
import { inboxCodec } from '../src/lib/veo-customer-shards.mjs';

const main=maintenanceClient(), remote=secondaryClient();
const step=schemaMigrationPlan().find(s=>s.name==='202612150022_veo_conversation_transport.sql');
const sql=fs.readFileSync('database/conversation-shards/inbox.sql','utf8').replaceAll('\r\n','\n').replace(/^(BEGIN|COMMIT);$/gm,'');
const hash=digest(JSON.stringify([RESTORED_PROJECT,SHARD_PROJECT,SHARD_OWNER,step.sha256,sql]));
const report={phase:'connect',hash};
const one=async(db,text,args)=>(await db.query(text,args)).rows[0];
async function grants(db,sig){
    assert((await one(db,`SELECT NOT has_function_privilege('anon',$1,'EXECUTE')
        AND NOT has_function_privilege('authenticated',$1,'EXECUTE')
        AND has_function_privilege('service_role',$1,'EXECUTE') allowed`,[sig])).allowed);
}
async function controls(){
    return one(main,`SELECT (SELECT count(*) FROM veo_routing.pages WHERE route_writes) enabled,
        (SELECT count(*) FROM veo_routing.tickets) tickets,
        (SELECT count(*) FROM veo_routing.destinations WHERE accepting) accepting,
        (SELECT count(*) FROM veo_routing.lanes) pinned,
        (SELECT count(*) FROM public.veo_event_inbox WHERE status<>'done') pending,
        (SELECT count(*) FROM veo_routing.buckets) buckets`);
}
try{
    const commit=process.argv[2]==='--commit='+hash;
    assert(!process.argv[2]||commit);
    await Promise.all([main.connect(),remote.connect()]);
    const found=(await one(main,"SELECT to_regprocedure('public.veo_conversation_queue(text,jsonb)') IS NOT NULL installed")).installed;
    report.phase='preflight';
    await beginMaintenance(main,found?[]:[step.name],report);
    const before=await controls();
    assert([before.enabled,before.tickets,before.accepting].every(v=>Number(v)===0));
    assert(Number(before.buckets)===1024);
    assert.equal((await one(remote,'SELECT id FROM veo_messages.identity')).id,SHARD_OWNER);
    report.phase='owner';
    await remote.query("BEGIN;SET LOCAL lock_timeout='500ms';SET LOCAL statement_timeout='10s'");
    if(!(await one(remote,"SELECT to_regclass('veo_messages.inbox') IS NOT NULL installed")).installed){
        await remote.query(sql);
        await remote.query('CREATE TABLE veo_messages.inbox_install(receipt text PRIMARY KEY)');
        await remote.query('INSERT INTO veo_messages.inbox_install VALUES($1)',[hash]);
    }
    assert.equal((await one(remote,'SELECT receipt FROM veo_messages.inbox_install')).receipt,hash);
    await grants(remote,'public.veo_sealed_inbox(uuid,jsonb)');
    report.phase='core';
    if(!found){
        await main.query(step.sql);
        await main.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
            [step.name,step.sha256,RESTORED_PROJECT]);
    }
    await grants(main,'public.veo_conversation_queue(text,jsonb)');
    assert.deepEqual((await one(main,"SELECT public.veo_conversation_queue('reserve','[]') result")).result,[]);
    assert.deepEqual((await one(main,"SELECT public.veo_conversation_queue('pending',$1) result",
        [JSON.stringify({owner:SHARD_OWNER,after:'0'})])).result,[]);
    report.phase='rollback encrypted probe';
    const num=async()=>Number((await one(remote,'SELECT count(*) n FROM veo_messages.inbox')).n);
    const initial=await num();
    const codec=inboxCodec({owner:SHARD_OWNER,key:randomBytes(16).toString('hex'),page:'synthetic',tenant:'synthetic',
        peer:'fixture',seq:'1',digest:'probe'});
    const original=codec.seal('probe');
    const call=async body=>(await one(remote,'SELECT public.veo_sealed_inbox($1,$2) result',
        [SHARD_OWNER,JSON.stringify([{id:codec.handle,body}])])).result[codec.handle];
    await remote.query('SAVEPOINT simulation');
    assert.equal(codec.open(await call(original)),'probe');
    assert((await call(codec.seal('late retry')))===original);
    assert((await call())===original);
    assert.equal(await num(),initial+1);
    await remote.query('ROLLBACK TO SAVEPOINT simulation');
    assert.equal(await num(),initial);
    assert.deepEqual(await controls(),before);
    report.phase='owner commit';
    await remote.query(commit?'COMMIT':'ROLLBACK');
    report.phase='Core commit';
    await main.query(commit?'COMMIT':'ROLLBACK');
    assert.deepEqual(await controls(),before);
    Object.assign(report,before,{phase:commit?'committed':'rehearsed',probeRemoved:true,replayStable:true});
}catch(e){
    report.error=e.code||e.name;
    report.routine=e.routine;
    process.exitCode=1;
}finally{
    await Promise.allSettled([main.end(),remote.end()]);
    console.log(JSON.stringify(report));
}
