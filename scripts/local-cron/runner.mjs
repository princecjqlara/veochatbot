import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT,loadConfig,readJson,writeJson } from './config.mjs';
import { matchesSecret } from './shared.mjs';
import { createEngine,validateJobs,responseResult } from './core.mjs';
import { preflight } from './vercel.mjs';

const c=await loadConfig(),manifest=validateJobs(await readJson(path.join(ROOT,'jobs.json')));
const statusFile=path.join(ROOT,'status.json'),stateFile=path.join(ROOT,'state.json');
let state;try{state=await readJson(stateFile);}catch(error){if(error.code!=='ENOENT')throw error;state={jobs:{}};}
if(!state.jobs||typeof state.jobs!=='object')throw Error('Cron state is corrupt; preserve and investigate it before restarting');
let stopping=false,engine;
const health={kind:c.kind,instance:c.instance,pid:process.pid,target:c.targetOrigin,startedAt:new Date().toISOString(),state:'starting',schedules:manifest.jobs.length};
if(!c.enabled){await writeJson(statusFile,{...health,state:'disabled'});process.exit(0);}
const server=http.createServer(async(req,res)=>{
    if(req.method==='GET'&&req.url==='/status'){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({...health,activeJobs:[...(engine?.active.keys()||[])]}));return;}
    if(req.method==='POST'&&req.url==='/stop'&&matchesSecret(req.headers['x-local-cron-control'],c.controlSecret)){
        stopping=true;res.writeHead(200);res.end('{"stopping":true}');return;
    }res.writeHead(403);res.end();
});
try{await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(c.lockPort,'127.0.0.1',resolve);});}
catch(error){if(error.code==='EADDRINUSE'){
    const response=await fetch('http://127.0.0.1:'+c.lockPort+'/status',{signal:AbortSignal.timeout(2000)}),owner=await response.json();
    if(owner.instance!==c.instance||owner.kind!==c.kind)throw Error('Cron lock port is occupied by a different process');
    console.log('Local cron is already running; a second runner was not started.');process.exit(0);
}throw error;}
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{stopping=true;});
async function boundedJson(response){
    const reader=response.body?.getReader();if(!reader)return null;const chunks=[];let bytes=0;
    try{for(;;){const {value,done}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>1024**2)throw Error('Cron response exceeds bound');chunks.push(value);}}
    catch(error){await reader.cancel().catch(()=>{});throw error;}
    try{return JSON.parse(Buffer.concat(chunks).toString());}catch{throw Error('Cron endpoint did not return JSON');}
}
engine=createEngine({manifest,state,maxConcurrent:c.maxConcurrent||2,persist:value=>writeJson(stateFile,value),invoke:async(job,signal)=>{
    const response=await fetch(new URL(job.path,c.targetOrigin),{method:'GET',headers:{authorization:'Bearer '+c.cronSecret,'user-agent':'VEO-Local-Cron/1.0'},
        redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(job.timeoutSeconds*1000)]),cache:'no-store'});
    const payload=await boundedJson(response);return responseResult(response.status,payload,response.headers.get('retry-after'));
}});
let gate={ready:false,reason:'not_checked'},nextCheck=0,lastHeartbeat=0;
try{
    while(!stopping){
        const now=Date.now();
        if(now>=nextCheck){
            const current=await loadConfig();if(!current.enabled){stopping=true;break;}
            if(current.instance!==c.instance||current.targetOrigin!==c.targetOrigin||current.project.projectId!==c.project.projectId)throw Error('Restart cron after changing its target');
            try{gate=await preflight(c);}catch{gate={ready:false,reason:'CLOUD_SCHEDULER_VERIFICATION_UNAVAILABLE'};}
            nextCheck=now+(gate.ready?30000:60000);health.gate=gate;health.state=gate.ready?'running':'waiting';
        }
        if(gate.ready)await engine.tick();
        if(engine.stopped)throw Error('Cron state persistence failed; admissions stopped');
        if(now-lastHeartbeat>=10000){health.heartbeatAt=new Date().toISOString();health.activeJobs=[...engine.active.keys()];await writeJson(statusFile,health);lastHeartbeat=now;}
        await new Promise(resolve=>setTimeout(resolve,1000));
    }
    health.state='stopped';
}catch(error){health.state='failed';health.error=error.code||error.message;process.exitCode=1;}
finally{
    await engine.stop().catch(()=>{health.state='failed';process.exitCode=1;});health.finishedAt=new Date().toISOString();await writeJson(statusFile,health);
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
}
