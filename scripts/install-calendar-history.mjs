import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT,restoredCatalogQuery,migrationInventory} from './lib/veo-restored-baseline.mjs';
import {SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';

const db=maintenanceClient(), plan=schemaMigrationPlan(), step=plan.find(s=>s.name.startsWith('202612150027_'));
const out={phase:'preflight',hash:step.sha256};
const one=async(q,p)=>(await db.query(q,p)).rows[0];
try{
    const commit=process.argv[2]==='--commit='+step.sha256;
    assert(process.argv.length===2 || (process.argv.length===3 && commit));
    await db.connect();
    await beginMaintenance(db,[step.name],out);
    assert((await one(`SELECT NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
        AND NOT EXISTS(SELECT FROM veo_routing.tickets)
        AND NOT EXISTS(SELECT FROM app_private.veo_event_archives WHERE state='staged')
        AND EXISTS(SELECT FROM veo_routing.destinations WHERE id=$1 AND NOT accepting) ok`,[SHARD_OWNER])).ok);
    out.phase='migration';
    await db.query(step.sql);
    await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
        [step.name,step.sha256,RESTORED_PROJECT]);
    const evidence=await one(restoredCatalogQuery);
    out.functions=evidence.functions;
    out.phase='probe';
    assert((await one(`SELECT NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) u
       WHERE has_table_privilege(u,'veo_routing.calendar_records','SELECT')
       OR has_table_privilege(u,'veo_routing.calendar_batches','SELECT')
       OR has_function_privilege(u,'veo_routing.calendar_replay(text)','EXECUTE'))
       AND (SELECT count(*) FROM veo_routing.cold_records)=(SELECT count(*) FROM veo_routing.offloaded) ok`)).ok);
    await db.query('SAVEPOINT probe');
    const sample=await one(`SELECT c.page_id,p.veo_tenant_id tenant,p.fb_page_id fb,c.message_id mid,
        p.fb_page_id||':messaging:'||app_private.veo_calendar_unpack_mid(c.message_id) k
        FROM app_private.veo_calendar_messages_compact c JOIN public.pages p ON p.id=c.page_id
        WHERE NOT c.manual_source AND get_byte(c.message_id,0)=1 AND p.veo_enabled LIMIT 1`);
    const {number}=await one(`INSERT INTO veo_routing.calendar_batches(batch,owner_id,page_id,tenant_id,fb_page_id,backup_hash,rows_verified)
       VALUES(gen_random_uuid(),$1,$2,$3,$4,repeat('0',64),1) RETURNING number`,[SHARD_OWNER,sample.page_id,sample.tenant,sample.fb]);
    assert.equal((await db.query(`UPDATE app_private.veo_calendar_messages_compact SET history_number=$1,
       history_received=now(),history_digest=sha256('test'),history_evidence=false WHERE page_id=$2 AND message_id=$3`,
    [number,sample.page_id,sample.mid])).rowCount,1);
    assert((await one(`SELECT veo_routing.calendar_replay($1) AND NOT veo_routing.calendar_replay($1||':extra')
       AND NOT veo_routing.calendar_replay(replace($1,':messaging:',':standby:'))
       AND EXISTS(SELECT FROM veo_routing.calendar_records WHERE event_key=$1 AND number=$2) ok`,[sample.k,number])).ok);
    for(const [sql,params] of [
        ['DELETE FROM app_private.veo_calendar_messages_compact WHERE page_id=$1 AND message_id=$2',[sample.page_id,sample.mid]],
        ['UPDATE public.pages SET fb_page_id=fb_page_id||chr(48) WHERE id=$1',[sample.page_id]],
        ['DELETE FROM veo_routing.calendar_batches WHERE number=$1',[number]]
    ]){
        await db.query('SAVEPOINT denied');
        await assert.rejects(db.query(sql,params),e=>e.code==='P0001');
        await db.query('ROLLBACK TO denied');
    }
    await db.query('ROLLBACK TO probe');
    const receipts=(await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations')).rows;
    out.missing=migrationInventory(plan,receipts,RESTORED_PROJECT,evidence).failures.length;
    if(commit)assert.equal(out.missing,0);
    await db.query(commit?'COMMIT':'ROLLBACK');
    out.phase=commit?'installed':'rehearsed';
}catch(e){
    out.error=e.code||e.name;out.routine=e.routine;out.position=e.position||e.internalPosition;
    out.line=e.stack?.match(/install-calendar-history\.mjs:(\d+)/)?.[1];process.exitCode=1;
}finally{await db.end().catch(()=>{});console.log(JSON.stringify(out));}
