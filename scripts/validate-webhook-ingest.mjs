import fs from 'node:fs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { digest } from './lib/database-migration-safety.mjs';
const directory = '.vercel/webhook-ingest-repair';fs.mkdirSync(directory, { recursive: true });
const files = ['supabase/migrations/202612030001_veo_webhook_ingest_batches.sql', 'src/lib/veo-events.ts',
    'src/app/api/facebook/partner-webhook/route.ts', 'src/app/api/facebook/partner-webhook/route.test.ts',
    'src/lib/__tests__/veo-events.test.ts', 'src/lib/__tests__/veo-webhook-ingest-batches-sql.test.ts',
    'scripts/test-receipt-cleanup.mjs', 'scripts/release-webhook-ingest.mjs'];
const fingerprint = () => digest(JSON.stringify(files.map(name => [name, digest(fs.readFileSync(name))])));
const report = { at: new Date().toISOString(), fingerprint: fingerprint(), checks: [] };
try {
    for (const [name, args] of [
        ['regression', ['scripts/test-receipt-cleanup.mjs']],
        ['types', ['node_modules/typescript/bin/tsc', '--noEmit', '--incremental', 'false', '-p', 'tsconfig.check.json']],
        ['build', ['node_modules/next/dist/bin/next', 'build']]
    ]) {
        console.log(JSON.stringify({ stage: name, status: 'running' }));
        const output = fs.openSync(directory + '/' + name + '.log', 'w');
        const child = spawn(process.execPath, args, { stdio: ['ignore', output, output], windowsHide: true,
            env: { ...process.env, NODE_ENV: name === 'build' ? 'production' : 'test' } });
        let code;
        try { code = await new Promise((resolve, reject) => { child.once('error', reject);child.once('exit', resolve); }); }
        finally { fs.closeSync(output); }
        report.checks.push({ name, exit_code: code });
        assert.equal(code, 0, name + ' validation failed');
        assert.equal(fingerprint(), report.fingerprint, 'Repair files changed while validation was running');
    }
    report.passed = true;
} catch (error) { report.passed = false;report.error = error.message;process.exitCode = 1; }
finally {
    report.finished_at = new Date().toISOString();
    fs.writeFileSync(directory + '/validate-local.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
}
