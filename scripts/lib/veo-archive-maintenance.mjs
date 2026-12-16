import {build} from 'esbuild';
import assert from 'node:assert/strict';
import {archiveCapacityAvailable} from './event-archive-local.mjs';
import {RESTORED_PROJECT} from './veo-restored-baseline.mjs';

// Use the same live host resource measurements as the scheduled monitor.
export async function sampleArchiveHost() {
    assert.equal(process.env.VEO_DATABASE_PROJECT_REF,RESTORED_PROJECT);
    assert.notEqual(process.env.VEO_LOCAL_BACKEND,'true');
    assert.equal(new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).origin,'https://'+RESTORED_PROJECT+'.supabase.co');
    const built=await build({entryPoints:['src/lib/veo-storage-health.ts'],platform:'node',
        bundle:true,write:false,format:'esm',logLevel:'silent'});
    const {readStorageMetrics}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'));
    const sample=await readStorageMetrics();
    assert(sample.available&&sample.resource_metrics_available&&Math.abs(Date.now()/1000-sample.resource_sample_epoch)<90);
    return sample;
}
export async function requireArchiveCapacity(db,sample) {
    const health=(await db.query('SELECT public.veo_record_storage_metrics($1::jsonb) h',[sample])).rows[0].h;
    assert(archiveCapacityAvailable(health));
    await db.query('SELECT app_private.veo_archive_capacity()');
    return health;
}
