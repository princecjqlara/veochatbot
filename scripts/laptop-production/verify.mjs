import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT,repo,readJson,writeJson,sha256 } from './config.mjs';
await fs.mkdir(path.join(ROOT,'evidence'),{recursive:true});
const reportFile=path.join(ROOT,'evidence/production-focused.tests.json'),log=await fs.open(path.join(ROOT,'evidence/tests.log'),'w');
const files=['scripts/laptop-production/config.mjs','scripts/laptop-production/gateway.mjs','scripts/laptop-production/scheduler.mjs',
    'scripts/laptop-production/gateway.test.mjs','scripts/laptop-production/scheduler.test.mjs',
    'scripts/laptop-production/frontend.mjs','scripts/laptop-production/frontend.test.mjs',
    'scripts/laptop-production/dump-checksums.mjs','scripts/laptop-production/dump-checksums.test.mjs',
    'scripts/laptop-production/backup-restore.mjs','scripts/laptop-production/configure-backend.mjs'];
const hashes={};for(const file of files)hashes[file]=sha256(await fs.readFile(path.join(repo,file)));
const started=Date.now(),child=spawn(process.execPath,['--max-old-space-size=1024',path.join(repo,'node_modules/vitest/vitest.mjs'),'run','--maxWorkers=1','--minWorkers=1',
    '--reporter=json','--outputFile='+reportFile,...files.filter(file=>file.endsWith('.test.mjs'))],{cwd:repo,windowsHide:true,env:{...process.env,UV_THREADPOOL_SIZE:'2'},stdio:['ignore',log.fd,log.fd]});
const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});await log.close();
let result;try{result=await readJson(reportFile);}catch{}
const report={at:new Date().toISOString(),passed:code===0&&result?.success===true,exit_code:code,tests_passed:result?.numPassedTests,tests_failed:result?.numFailedTests,
    elapsed_ms:Date.now()-started,max_workers:1,max_old_space_mb:1024,source_sha256:hashes};
await writeJson(path.join(ROOT,'evidence/tests.json'),report);console.log(JSON.stringify(report));process.exitCode=report.passed?0:1;
