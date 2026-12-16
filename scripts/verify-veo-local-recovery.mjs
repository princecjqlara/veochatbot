// Independently reopen a bounded range of DPAPI copies and compare their
// records with live immutable manifests and replay positions. No uploads.
import assert from 'node:assert/strict';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {archiveSnapshot} from './lib/veo-verified-pair.mjs';
import {readRecovery} from './lib/veo-local-recovery.mjs';
import {encodeEventKey} from '../src/lib/veo-event-archive-codec.mjs';
import {digest} from './lib/database-migration-safety.mjs';

const db=maintenanceClient(),start=Number(process.argv[2]),end=Number(process.argv[3]);
const report={verified:false,start,end,files:0,records:0,bytes:0,raw:0};
let step='snapshot';
const snapshot=async()=>{
    await db.query('BEGIN READ ONLY');
    const list=await archiveSnapshot(db,start-1,end);
    await db.query('ROLLBACK');
    return list;
};
try{
    assert(process.argv.length===4 && Number.isSafeInteger(start) && Number.isSafeInteger(end)
       && start>=174 && end>=start && end-start<128);
    await db.connect();
    const list=await snapshot();
    assert(list.length>0 && list.at(-1).archive_number===end && list[0].archive_number===start);
    step='restore';
    for(const m of list){
        assert(Number(m.private_count)===2 && m.object_version && m.backup_version &&
            m.object_version===m.current_primary && m.backup_version===m.current_backup);
        const copy=await readRecovery(m.id);
        for(const k of ['id','archive_number','page_id','tenant_id','object_path','raw_sha256',
            'compressed_sha256','raw_bytes','compressed_bytes','codec','row_count'])assert.equal(m[k],copy.manifest[k]);
        assert(m.last_index===m.row_count-1 && m.keys.length===m.row_count && copy.records.length===m.row_count);
        assert(copy.records.every((line,i)=>encodeEventKey(JSON.parse(line).event_key).toString('hex')===m.keys[i]));
        report.files++;
        report.records+=m.row_count;
        report.bytes+=m.compressed_bytes;
        report.raw+=m.raw_bytes;
    }
    step='recheck';
    assert.equal(digest(JSON.stringify(list)),digest(JSON.stringify(await snapshot())));
    report.verified=true;
}catch(e){
    report.failure={step,code:e.code||'FAILED'};
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
