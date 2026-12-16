// One aggregate checkpoint for the pinned pair, including when Vercel is paused.
// No lease, migration, queue processing or scheduled job changes.
import assert from 'node:assert/strict';
import {maintenanceClient,storageJob} from './lib/veo-paused-maintenance.mjs';
import {sampleArchiveHost} from './lib/veo-archive-maintenance.mjs';
import {readOwnerCapacity} from '../src/lib/veo-owner-capacity.mjs';

const db=maintenanceClient();
const report={recorded:false};
try {
    assert.equal(process.argv.length,2);
    const [main,history_owner]=await Promise.all([
        sampleArchiveHost().catch(()=>({available:false})),
        readOwnerCapacity().catch(()=>({available:false}))
    ]);
    await db.connect();
    await db.query("BEGIN; SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='500ms'");
    const {rows:[row]}=await db.query(`SELECT public.veo_record_storage_metrics($1) h,
        EXISTS(SELECT FROM cron.job WHERE active AND (${storageJob})) job`,[{...main,history_owner}]);
    const {h}=row;
    assert(h?.growth);
    await db.query('COMMIT');
    Object.assign(report,{recorded:true,coreFresh:main.available && h.metrics_fresh && h.resource_metrics_fresh,
        ownerFresh:history_owner.available && h.growth.owner_fresh,
        storageJobActive:row.job,upkeepFresh:h.maintenance_healthy,
        optionalWorkPaused:h.optional_work_paused,growth:h.growth});
    if(!report.coreFresh || !report.ownerFresh || !row.job || !h.maintenance_healthy)process.exitCode=1;
    else if(h.optional_work_paused || h.growth.pause_imports || h.growth.core.week_at_risk ||
        h.growth.owner?.week_at_risk)process.exitCode=2;
} catch (error) {
    report.error=error.code||error.name;
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
