import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { loadEnvFile } from 'node:process';
import { existsSync } from 'node:fs';

if (existsSync('.env.local')) loadEnvFile('.env.local');
const output = 'node_modules/.cache/veo-studio';
await build({ entryPoints: ['src/lib/hosted-studio.ts','src/lib/studio-worker.ts', 'src/lib/studio-client.ts', 'src/lib/video-worker.ts'], bundle: true,
    platform: 'node', format: 'cjs', packages: 'external', outdir: output, outExtension: { '.js': '.cjs' } });
const require = createRequire(import.meta.url);
const { studioClient } = require('../' + output + '/studio-client.cjs');
const { runStudioQueue } = require('../' + output + '/studio-worker.cjs');
const dir = process.env.VEO_STUDIO_DIR;
const { runVideoQueue } = require('../' + output + '/video-worker.cjs');
const production = !!process.env.VEO_PRODUCTION_PAGE_IDS?.trim();
const localProduction = production && (process.env.VEO_VIDEO_PROVIDER || 'studio') === 'studio';
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
if (!production && !process.env.VEO_STUDIO_PAGE_IDS?.trim()) {
    if (!process.argv.includes('--run') && process.env.VEO_VIDEO_PROVIDER==='hosted_studio') {
        const {hostedHealth}=require('../'+output+'/hosted-studio.cjs');
        const status=await hostedHealth([]);
        console.log('Saved Studio connection',status.version,'Video ready:',status.videoReady,'No enrolled Pages.');
        process.exit(0);
    }
    throw Error('Set VEO_PRODUCTION_PAGE_IDS for video orders or VEO_STUDIO_PAGE_IDS for script-only Pages.');
}
if (production) {
    if (process.env.VEO_PRODUCTION_PAGE_IDS.split(',').some(id=>!uuid.test(id.trim()))) {
        throw Error('Use comma-separated VEO Page UUIDs for VEO_PRODUCTION_PAGE_IDS.');
    }
}
if (production && process.env.VEO_VIDEO_PROVIDER==='hosted_studio') {
    const {hostedHealth}=require('../'+output+'/hosted-studio.cjs');
    const status=await hostedHealth(process.env.VEO_PRODUCTION_PAGE_IDS.split(',').map(id=>id.trim()));
    console.log('Studio jobs API',status.version,'Video ready:',status.videoReady);
    if (!status.videoReady && process.env.VEO_VIDEO_STAGES?.includes('render'))throw Error('Studio video unavailable');
} else if (production && !localProduction) {
    if (process.env.VEO_VIDEO_PROVIDER !== 'remote') throw Error('Set VEO_VIDEO_PROVIDER to studio or remote.');
    for (const name of ['VEO_VIDEO_API_URL','VEO_VIDEO_API_KEY','VEO_VIDEO_CALLBACK_URL']) {
        if (!process.env[name]?.trim()) throw Error('Set ' + name + ' first.');
    }
    console.log('Remote provider configuration present. No test messages sent.');
}
let client;
if (localProduction || !production || process.env.VEO_STUDIO_PAGE_IDS?.trim()) {
    if (localProduction && !process.env.VEO_STUDIO_OPENAI_KEY?.trim()) throw Error('Set VEO_STUDIO_OPENAI_KEY on the Studio worker.');
    if (!dir) throw new Error('Set VEO_STUDIO_DIR to the local folder containing server.mjs.');
    client = studioClient(dir, (await readFile(join(dir, 'private', 'api-key.txt'), 'utf8')).trim());
    const health = await client.health();
    if (!health.api || !health.codexInstalled) throw new Error('Check Studio and the local Codex installation.');
    if (localProduction && !health.managedResources) throw Error('Enable resource links on the Studio API server first.');
    if (localProduction && !health.videoReady) throw Error('Start Studio with video enabled and verify Docker.');
    console.log('Studio authenticated. Codex executable found.');
}
if (process.argv.includes('--run')) {
    // The startup checks above apply to both the check and run commands.
    for (;;) {
        if (process.env.VEO_LOCAL_TEST === 'true' || process.env.VEO_DATABASE_RECOVERY_MODE === 'true' ||
            Date.parse(process.env.VEO_BACKGROUND_PAUSED_UNTIL || '') > Date.now()) { await sleep(15000); continue; }
        if (production) {
            try { await runVideoQueue(localProduction ? client : undefined); }
            catch { console.error('Video queue unavailable. Check the production migration and scope.'); }
        }
        try { await runStudioQueue(client,localProduction); }
        catch { console.error('Queue unavailable. Verify VEO settings and migration.'); }
        await sleep(15000);
    }
}
