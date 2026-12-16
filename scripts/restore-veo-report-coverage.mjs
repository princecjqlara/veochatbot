// One bounded installation of the independently rehearsed December snapshot.
// No archive worker, inbox mutation, dispatch, export or subscription changes.
import assert from 'node:assert/strict';
import {createClient} from '@supabase/supabase-js';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {archiveSnapshot,verifyArchivePair} from './lib/veo-verified-pair.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT,restoredCatalogQuery,migrationInventory} from './lib/veo-restored-baseline.mjs';
import {sampleArchiveHost,requireArchiveCapacity} from './lib/veo-archive-maintenance.mjs';

const snapshot='4907ba64661e882a6998ea7e48c0f9882dab0a3282c7cc78792de03570d0c057';
const plan=schemaMigrationPlan(),item=plan.find(x=>x.name.startsWith('202612150005_'));
const api=createClient('https://'+RESTORED_PROJECT+'.supabase.co',process.env.SUPABASE_SERVICE_ROLE_KEY,{
    auth:{persistSession:false,autoRefreshToken:false},
    global:{fetch:(url,options)=>fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(15000)})}
});
const report={downloads:0,bytes:0,replacedVersionPairs:0,applied:false};
const input=[];
const expected=async db=>{
    const list=await archiveSnapshot(db);
    assert.equal(digest(JSON.stringify(list)),snapshot);
    return list;
};
const inspect=async db=>(await db.query(`SELECT
    (SELECT count(*)::int FROM app_private.veo_history_reports) projected,
    (SELECT coalesce(sum(jsonb_array_length(events)),0)::int FROM app_private.veo_history_reports) events,
    (SELECT count(*)::int FROM app_private.veo_history_reports WHERE events='[]') empty,
    (SELECT count(*)::int FROM (SELECT DISTINCT page_id FROM app_private.veo_event_archives WHERE state='committed') p
       CROSS JOIN LATERAL app_private.veo_report_history(p.page_id,'infinity') e) visible,
    (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='committed'
       AND NOT app_private.veo_history_ready(page_id)) pending,
    pg_total_relation_size('app_private.veo_history_reports')::int allocated,
    (SELECT count(*)::int FROM public.veo_event_inbox WHERE status<>'done') queued,
    pg_database_size(current_database()) bytes,
    has_function_privilege('service_role','public.veo_export_history(uuid,uuid)','EXECUTE')
       AND NOT has_function_privilege('anon','public.veo_export_history(uuid,uuid)','EXECUTE')
       AND NOT has_function_privilege('authenticated','public.veo_export_history(uuid,uuid)','EXECUTE')
       AND NOT has_table_privilege('service_role','app_private.veo_history_reports','SELECT') private`)).rows[0];
let stage='preflight';
async function install(apply){
    const db=maintenanceClient();
    try{
        stage='capacity';
        const sample=await sampleArchiveHost();
        await db.connect();
        await beginMaintenance(db,[],report);
        // Recovery is one bounded schema transaction under the actual archive
        // capacity lock. Do not unpause optional imports or change thresholds.
        const health=await requireArchiveCapacity(db,sample);
        const initial=Number(health.database_bytes);
        assert(initial>0&&initial<630000000);
        stage='lock';
        await db.query(`LOCK TABLE app_private.veo_event_archive_control,app_private.veo_event_archives,
            app_private.veo_event_archive_keys,public.conversation_export_jobs IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
        assert((await db.query(`SELECT NOT EXISTS(SELECT FROM app_private.veo_event_archive_control WHERE lease_until>now())
          AND NOT EXISTS(SELECT FROM app_private.veo_event_archives WHERE state='staged')
          AND NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE status IN ('queued','running'))
          AND to_regclass('app_private.veo_history_reports') IS NULL ok`)).rows[0].ok);
        await expected(db);
        stage='schema';
        await db.query(item.sql);
        stage='project';
        for(let start=0;start<input.length;start+=6){
            const part=input.slice(start,start+6);
            const result=await db.query(`SELECT app_private.veo_project_history(x.n,x.lines) n
                FROM jsonb_to_recordset($1::jsonb) x(n int,lines text[])`,[JSON.stringify(part)]);
            assert.equal(result.rowCount,part.length);
        }
        stage='validate';
        await expected(db);
        await db.query('SELECT app_private.veo_archive_capacity()');
        const details=await inspect(db);
        assert(details.private&&details.projected===168&&details.events===773&&details.visible===773&&details.empty===120&&
            details.pending===0&&details.queued===49545&&details.allocated<=524288&&Number(details.bytes)<=initial+1048576);
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
            [item.name,item.sha256,RESTORED_PROJECT]);
        const receipts=(await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations')).rows;
        assert.deepEqual(migrationInventory(plan,receipts,RESTORED_PROJECT,(await db.query(restoredCatalogQuery)).rows[0]).failures,[]);
        stage='finish';
        await db.query(apply?'COMMIT':'ROLLBACK');
        if(apply){
            report.applied=true;
            report.after=await inspect(db);
            assert(report.after.pending===0&&report.after.visible===773);
        } else {
            assert((await db.query("SELECT to_regclass('app_private.veo_history_reports') IS NULL ok")).rows[0].ok);
            report.rehearsal=details;
        }
    }catch(error){
        await db.query('ROLLBACK').catch(()=>{});
        throw error;
    }finally{await db.end().catch(()=>{});}
}
try{
    assert(process.argv.length===2||(process.argv.length===3&&process.argv[2]==='--install='+snapshot));
    assert(item.compatibleSha256.includes('49bfe44247a6292fb503dcdf159fecac55ea8f9831d41a955b2173b6b8880d8c'));
    const db=maintenanceClient();
    let list;
    try{
        await db.connect();
        await beginMaintenance(db,[],report);
        list=await expected(db);
        assert((await db.query("SELECT to_regclass('app_private.veo_history_reports') IS NULL ok")).rows[0].ok);
        await db.query('ROLLBACK');
    }finally{await db.end().catch(()=>{});}
    stage='verify';
    for(const m of list){
        const lines=await verifyArchivePair(api,m,report);
        input.push({n:m.archive_number,lines});
        if(input.length%40===0)console.error('Verified archive pairs',input.length);
    }
    assert(report.bytes===4906836&&report.downloads===336&&input.length===168);
    await install(false);
    if(process.argv[2])await install(true);
}catch(e){
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
}finally{
    input.length=0;
    console.log(JSON.stringify(report,null,2));
}
