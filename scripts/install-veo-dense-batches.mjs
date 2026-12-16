import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT,restoredCatalogQuery,migrationInventory} from './lib/veo-restored-baseline.mjs';
import {sampleArchiveHost,requireArchiveCapacity} from './lib/veo-archive-maintenance.mjs';
const plan=schemaMigrationPlan(),item=plan.find(m=>m.name.startsWith('202612150015_'));
const db=maintenanceClient(),token=process.argv[2];
const report={passed:false,commit:!!token};
const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
let stage='preflight';
try{
    assert(process.argv.length===2 || (process.argv.length===3 && /^--commit=[a-f0-9]{64}$/.test(token)));
    await db.connect();
    await beginMaintenance(db,[item.name],report);
    const before=await one(restoredCatalogQuery);
    stage='install';
    await db.query(item.sql);
    const trial=await one(restoredCatalogQuery);
    report.functions=trial.functions;
    assert(trial.functions!==before.functions);
    stage='selection';
    await db.query('SAVEPOINT probe');
    await requireArchiveCapacity(db,await sampleArchiveHost());
    const lease=(await one('SELECT public.veo_event_archive_begin(true) token')).token;
    assert(lease);
    const t=Date.now();
    const result=(await one('SELECT public.veo_event_archive_next($1) AS data',[lease])).data;
    report.elapsedMs=Date.now()-t;
    assert(result.kind==='rows' && report.elapsedMs<3500);
    const lines=result.rows.map(r=>r.record_text);
    const rows=lines.map(s=>JSON.parse(s));
    report.probe={n:lines.length,bytes:Buffer.byteLength(lines.join('\n')+'\n')};
    assert(lines.length===250 && report.probe.bytes<=262144 && new Set(rows.map(r=>r.page_id)).size===1);
    assert(rows.every(r=>r.status==='done' && r.last_error===null && r.lease_until===null && Date.parse(r.received_at)<Date.now()-604800000));
    assert.equal(new Set(rows.map(r=>r.event_key)).size,rows.length);
    await db.query('ROLLBACK TO probe');
    report.fingerprint=digest(JSON.stringify([item.sha256,trial.functions,lines]));
    if(token){
        assert.equal(token,'--commit='+report.fingerprint);
        stage='inventory';
        await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',[item.name,item.sha256,RESTORED_PROJECT]);
        const records=(await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations')).rows;
        assert.deepEqual(migrationInventory(plan,records,RESTORED_PROJECT,trial).failures,[]);
    }
    await db.query(token?'COMMIT':'ROLLBACK');
    stage='postcheck';
    assert.deepEqual(await one(restoredCatalogQuery),token?trial:before);
    report.passed=true;
}catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.error={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
