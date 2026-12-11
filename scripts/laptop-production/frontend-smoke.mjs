import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { ROOT, repo, loadConfig, readJson, writeJson } from './config.mjs';

const c = await loadConfig(), prepared = await readJson(path.join(ROOT, 'frontend-package.json'));
const build = await readJson(path.join(ROOT, 'evidence/frontend-build.json'));
const directory = path.resolve(prepared.directory), relative = path.relative(path.join(repo, '.vercel'), directory);
if (prepared.instance !== c.instance || !build.passed || build.directory !== directory
    || !/^vercel-frontend-\d+$/.test(relative) || await fs.realpath(directory) !== directory)
    throw Error('A matching, successfully built frontend package is required');
const probe = net.createServer();
await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
const env = {};
for (const [key, value] of Object.entries(process.env))
    if (/^(?:path|systemroot|windir|comspec|temp|tmp|userprofile|appdata|localappdata|pathext)$/i.test(key)) env[key] = value;
Object.assign(env, { NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', NODE_OPTIONS: '--max-old-space-size=512' });
const log = await fs.open(path.join(directory, 'frontend-smoke.log'), 'w', 0o600);
const child = spawn(process.execPath, [path.join(repo, 'node_modules/next/dist/bin/next'), 'start', '-H', '127.0.0.1', '-p', String(port)],
    { cwd: directory, env, windowsHide: true, stdio: ['ignore', log.fd, log.fd] });
let exited = false, launchError;
const stopped = new Promise(resolve => { child.once('error', error => { launchError = error; exited = true; resolve(); }); child.once('exit', () => { exited = true; resolve(); }); });
const report = { at: new Date().toISOString(), passed: false, instance: c.instance, directory, statuses: {},
    apiHandlersServed: false, backendCredentialsProvided: false, publicDeploymentChanged: false };
try {
    const origin = 'http://127.0.0.1:' + port;
    for (let attempt = 0; attempt < 60; attempt++) {
        if (launchError || exited) throw Error('Frontend smoke server stopped before readiness');
        try { const response = await fetch(origin, { signal: AbortSignal.timeout(1000) }); await response.body?.cancel(); if (response.ok) break; } catch {}
        if (attempt === 59) throw Error('Frontend smoke server did not become ready');
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    let html;
    for (const [route, expected] of [['/', 200], ['/dashboard', 200], ['/dashboard/contacts/00000000-0000-4000-8000-000000000001', 200],
        ['/api/auth/providers', 404], ['/api/workspace', 404], ['/local-test', 404]]) {
        const response = await fetch(origin + route, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
        report.statuses[route] = response.status; assert.equal(response.status, expected, route);
        const body = await response.text(); if (route === '/') html = body;
    }
    const asset = /src="(\/_next\/static\/[^"\s]+\.js)"/.exec(html)?.[1]; assert(asset, 'Home page must reference a JavaScript asset');
    const response = await fetch(origin + asset, { signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200); await response.body?.cancel(); report.statuses.javascriptAsset = 200;
    assert(!exited, 'Frontend smoke server exited unexpectedly'); report.passed = true;
} catch (error) { report.error = error.message; process.exitCode = 1; }
finally {
    if (!exited) child.kill();
    await Promise.race([stopped, new Promise(resolve => { const timer = setTimeout(resolve, 3000); timer.unref(); })]);
    await log.close(); await writeJson(path.join(ROOT, 'evidence/frontend-smoke.json'), report);
}
console.log(JSON.stringify(report));
