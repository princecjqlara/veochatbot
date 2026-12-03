import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { ROOT, repo, runtime, client, assertDatabase, command, writeJson } from './runtime-common.mjs';
const c=await runtime();if(c.phase!=='migration')throw Error('Restart rehearsal is limited to the inactive migration');
const db=client(c);await db.connect();let before;
try{await assertDatabase(db,c);before=(await db.query('SELECT (SELECT count(*) FROM public.users)::int users,(SELECT count(*) FROM public.pages)::int pages,(SELECT count(*) FROM storage.objects)::int objects')).rows[0];}finally{await db.end();}
const old=await(await fetch('http://127.0.0.1:'+c.servicePort+'/health')).json();assert.equal(old.instance,c.instance);
await command(process.execPath,[path.join(repo,'scripts/laptop-production/control.mjs'),'stop']);
let down=false;for(let n=0;n<60;n++){try{await fetch('http://127.0.0.1:'+c.servicePort+'/health',{signal:AbortSignal.timeout(500)});}catch{down=true;break;}await new Promise(resolve=>setTimeout(resolve,250));}assert(down,'Old backend did not stop');
await command(process.execPath,[path.join(repo,'scripts/laptop-production/control.mjs'),'start']);
const current=await(await fetch('http://127.0.0.1:'+c.servicePort+'/health')).json();assert.equal(current.instance,c.instance);assert.notEqual(current.pid,old.pid);
const afterDb=client(c);await afterDb.connect();let after;try{await assertDatabase(afterDb,c);after=(await afterDb.query('SELECT (SELECT count(*) FROM public.users)::int users,(SELECT count(*) FROM public.pages)::int pages,(SELECT count(*) FROM storage.objects)::int objects')).rows[0];}finally{await afterDb.end();}assert.deepEqual(after,before);
await command(process.execPath,[path.join(repo,'scripts/laptop-production/acceptance.mjs')]);
const report={at:new Date().toISOString(),passed:true,instance:c.instance,oldPid:old.pid,newPid:current.pid,before,after,acceptancePassed:true,productionSwitched:false};
await writeJson(path.join(ROOT,'evidence/restart-test.json'),report);console.log(JSON.stringify(report));
