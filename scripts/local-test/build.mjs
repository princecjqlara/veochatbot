import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT,repo,config,save } from './common.mjs';
import { environment } from './environment.mjs';
const c=await config(),env=await environment(c);
const started=Date.now();
const log=await fs.open(path.join(ROOT,'evidence/build.log'),'w');
const child=spawn(process.execPath,[path.join(repo,'node_modules/next/dist/bin/next'),'build'],{cwd:repo,windowsHide:true,
    env:{...process.env,...env},stdio:['ignore',log.fd,log.fd]});
const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve);});await log.close();
await save(path.join(ROOT,'evidence/build.json'),{passed:code===0,exit_code:code,elapsed_ms:Date.now()-started,cpus:2,max_old_space_mb:1536,isolated_dist:'.next-local-test'});
console.log('Local production build '+(code===0?'passed':'failed')+'; evidence/build.log');process.exitCode=code||0;
