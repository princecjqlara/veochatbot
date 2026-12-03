import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, repo, RUNTIME, runtime, writeJson } from './runtime-common.mjs';
const action=process.argv[2],c=await runtime();
if(!['start','stop','status'].includes(action))throw Error('Use start, stop, or status');
const origin='http://127.0.0.1:'+c.servicePort;
async function health(){try{const r=await fetch(origin+'/health',{signal:AbortSignal.timeout(2000)});const data=await r.json();if(data.instance!==c.instance||data.kind!==c.kind)throw Error('Production service identity differs');return data;}catch(error){if(error.cause?.code==='ECONNREFUSED'||error.name==='TimeoutError')return null;throw error;}}
if(action==='status'){const data=await health();console.log(JSON.stringify(data||{running:false,instance:c.instance}));}
else if(action==='stop'){await writeJson(RUNTIME,{...c,enabled:false});const data=await health();if(data){const r=await fetch(origin+'/control/stop',{method:'POST',headers:{'x-pilot-control':c.controlSecret},signal:AbortSignal.timeout(5000)});if(!r.ok)throw Error('Service stop was rejected');}console.log(JSON.stringify({stopping:!!data,instance:c.instance}));}
else{
    await writeJson(RUNTIME,{...c,enabled:true});
    const current=await health();if(current){console.log(JSON.stringify({alreadyRunning:true,instance:c.instance}));process.exit(0);}
    const handle=await fs.open(path.join(ROOT,'supervisor.log'),'a',0o600);
    try{const child=spawn(process.execPath,[path.join(repo,'scripts/laptop-production/service.mjs')],{cwd:repo,windowsHide:true,detached:true,stdio:['ignore',handle.fd,handle.fd]});child.unref();}
    finally{await handle.close();}
    for(let n=0;n<60;n++){await new Promise(resolve=>setTimeout(resolve,500));const data=await health();if(data){console.log(JSON.stringify({started:true,instance:c.instance,phase:data.phase,app:'http://127.0.0.1:'+c.appPort}));process.exit(0);}}
    throw Error('Production service did not start; inspect its private supervisor.log');
}
