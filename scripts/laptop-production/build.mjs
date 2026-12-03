import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, repo, runtime, writeJson } from './runtime-common.mjs';
import { environment } from './environment.mjs';
const c = await runtime(), env = await environment(c, true), started = Date.now();
const log = await fs.open(path.join(ROOT, 'evidence/build.log'), 'w', 0o600);
try {
    const child = spawn(process.execPath, [path.join(repo, 'node_modules/next/dist/bin/next'), 'build'], {
        cwd:repo, windowsHide:true, env:{ ...process.env, ...env }, stdio:['ignore', log.fd, log.fd] });
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
    await writeJson(path.join(ROOT, 'evidence/build.json'), { at:new Date().toISOString(), passed:code === 0, exitCode:code,
        elapsedMs:Date.now() - started, instance:c.instance, source:'working tree', isolatedDist:'.next-laptop-production' });
    console.log(JSON.stringify({ passed:code === 0, exitCode:code, log:path.join(ROOT, 'evidence/build.log') }));
    if (code) process.exitCode = code;
} finally { await log.close(); }
