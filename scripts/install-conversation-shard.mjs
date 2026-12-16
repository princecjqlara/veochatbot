import assert from 'node:assert/strict';
import fs from 'node:fs';
import { maintenanceClient,beginMaintenance } from './lib/veo-paused-maintenance.mjs';
import { schemaMigrationPlan,digest } from './lib/database-migration-safety.mjs';
import { RESTORED_PROJECT } from './lib/veo-restored-baseline.mjs';
import { secondaryClient } from './lib/veo-second-database.mjs';
import { SHARD_OWNER,SHARD_PROJECT,historyCodec } from '../src/lib/veo-shard-history.mjs';

const core=maintenanceClient(), owner=secondaryClient();
const steps=schemaMigrationPlan().filter(s=>/^20261215001[89]_/.test(s.name));
const read=name=>fs.readFileSync('database/conversation-shards/'+name+'.sql','utf8')
    .replaceAll('\r\n','\n').replace(/^(BEGIN|COMMIT);$/gm,'');
const destination=[read('owner'),read('history')];
const hash=digest(JSON.stringify([RESTORED_PROJECT,SHARD_PROJECT,SHARD_OWNER,steps.map(s=>s.sha256),destination]));
const result={hash,phase:'connect'};
const one=async(db,sql,args)=>(await db.query(sql,args)).rows[0];
try {
    assert.equal(steps.length,2);
    historyCodec();
    await Promise.all([core.connect(),owner.connect()]);
    const installed=await one(core,"SELECT to_regnamespace('veo_routing') IS NOT NULL ok");
    const commit=process.argv[2]==='--commit='+hash;
    result.phase='core';
    await beginMaintenance(core,installed.ok?[]:steps.map(s=>s.name),result);
    result.phase='owner';
    await owner.query("BEGIN;SET LOCAL lock_timeout='1s';SET LOCAL statement_timeout='8s'");
    const identity=await one(owner,"SELECT to_regnamespace('veo_messages') IS NOT NULL ok");
    if(!identity.ok){
        assert((await one(owner,"SELECT NOT EXISTS(SELECT FROM pg_tables WHERE schemaname='public') empty")).empty);
        await owner.query(destination[0]);
        await owner.query('INSERT INTO veo_messages.identity(id) VALUES($1)',[SHARD_OWNER]);
        await owner.query(destination[1]);
        await owner.query('CREATE TABLE veo_messages.installation(fingerprint text PRIMARY KEY)');
        await owner.query('INSERT INTO veo_messages.installation VALUES ($1)',[hash]);
    }
    assert((await one(owner,`SELECT EXISTS(SELECT FROM veo_messages.identity WHERE id=$1)
        AND EXISTS(SELECT FROM veo_messages.installation WHERE fingerprint=$2)
        AND NOT has_function_privilege('anon','public.veo_read_sealed_event(uuid,uuid,text)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.veo_read_sealed_event(uuid,uuid,text)','EXECUTE')
        AND has_function_privilege('service_role','public.veo_read_sealed_event(uuid,uuid,text)','EXECUTE')
        AND NOT has_schema_privilege('service_role','veo_messages','USAGE') ok`,[SHARD_OWNER,hash])).ok);
    result.phase='directory';
    if(!installed.ok) {
        for(const step of steps){
            await core.query(step.sql);
            await core.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
                [step.name,step.sha256,RESTORED_PROJECT]);
        }
        await core.query('INSERT INTO veo_routing.destinations(id,accepting) VALUES ($1,false)',[SHARD_OWNER]);
    }
    assert((await one(core,`SELECT EXISTS(SELECT FROM veo_routing.destinations WHERE id=$1 AND NOT accepting)
        AND NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
        AND NOT has_function_privilege('anon','public.veo_shard_record(uuid,uuid,text)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.veo_shard_record(uuid,uuid,text)','EXECUTE')
        AND has_function_privilege('service_role','public.veo_shard_record(uuid,uuid,text)','EXECUTE')
        AND NOT has_schema_privilege('service_role','veo_routing','USAGE') ok`,[SHARD_OWNER])).ok);
    result.phase='owner-commit';
    await owner.query(commit?'COMMIT':'ROLLBACK');
    result.phase='core-commit';
    await core.query(commit?'COMMIT':'ROLLBACK');
    result.phase=commit?'committed':'rolled-back';
    result.previouslyInstalled=[installed.ok,identity.ok];
} catch(e) {
    result.error=e.code||e.name;
    result.position=e.position;
    process.exitCode=1;
} finally {
    await Promise.allSettled([core.end(),owner.end()]);
    console.log(JSON.stringify(result));
}
