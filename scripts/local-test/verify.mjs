import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT,repo,save } from './common.mjs';
const actions={
    typecheck:['node_modules/typescript/bin/tsc','--noEmit','--incremental','false','-p','tsconfig.check.json'],
    regression:['node_modules/vitest/vitest.mjs','run','--maxWorkers=1','--minWorkers=1',
        'scripts/local-test/security.test.mjs','src/lib/__tests__/local-backend.test.ts','src/lib/__tests__/local-contact-events.test.ts',
        'src/lib/__tests__/supabase-client.test.ts','src/lib/__tests__/page-access.test.ts','src/lib/__tests__/veo-receipt-availability.test.ts',
        'src/lib/__tests__/veo-workspace-auth.test.ts','src/lib/__tests__/workspace-session-jwt.test.ts','src/lib/__tests__/workspace-request-scope.test.ts',
        'src/lib/__tests__/veo-events.test.ts','src/app/api/workspace/receipts/route.test.ts','src/app/api/workspace/contacts/route.test.ts'],
    archives:['--test','scripts/laptop-event-archives.test.mjs','scripts/event-archive-local.test.mjs']
};
const action=process.argv[2];if(!actions[action])throw Error('Use typecheck, regression, or archives');
const log=await fs.open(path.join(ROOT,'evidence',action+'.log'),'w'),start=Date.now();
const child=spawn(process.execPath,['--max-old-space-size=1024',...actions[action]],{cwd:repo,windowsHide:true,env:{...process.env,UV_THREADPOOL_SIZE:'2'},stdio:['ignore',log.fd,log.fd]});
const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve);});await log.close();
await save(path.join(ROOT,'evidence',action+'.json'),{passed:code===0,exit_code:code,elapsed_ms:Date.now()-start,max_workers:1,memory_limit_mb:1024});
console.log((await fs.readFile(path.join(ROOT,'evidence',action+'.log'),'utf8')).split('\n').slice(-22).join('\n'));process.exitCode=code||0;
