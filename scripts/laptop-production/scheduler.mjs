import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT,loadConfig,readJson,writeJson } from './config.mjs';

function field(text,low,high) {
    const values=new Set();
    for(const term of text.split(',')){
        const parts=term.split('/');if(parts.length>2||parts.some(part=>!part))throw Error('Invalid cron field');
        const [range,stepText]=parts,step=stepText===undefined?1:Number(stepText);
        if(!Number.isInteger(step)||step<1||step>high-low+1)throw Error('Invalid cron step');
        let start,end;
        if(range==='*'){start=low;end=high;}
        else if(/^\d+-\d+$/.test(range)){[start,end]=range.split('-').map(Number);}
        else if(/^\d+$/.test(range)){start=Number(range);end=stepText===undefined?start:high;}
        else throw Error('Numeric cron fields required');
        if(start<low||end>high||start>end)throw Error('Cron field outside bounds');
        for(let value=start;value<=end;value+=step)values.add(value);
    }
    return {values,unrestricted:text==='*'};
}
export function cronMatches(expression,at) {
    const parts=expression.trim().split(/\s+/);if(parts.length!==5||!Number.isFinite(at.getTime()))throw Error('Five UTC cron fields and valid date required');
    const [minute,hour,day,month,weekday]=parts.map((part,index)=>field(part,...[[0,59],[0,23],[1,31],[1,12],[0,7]][index]));
    const dayMatches=day.values.has(at.getUTCDate()),weekMatches=weekday.values.has(at.getUTCDay())||(at.getUTCDay()===0&&weekday.values.has(7));
    const calendar=day.unrestricted&&weekday.unrestricted?true:day.unrestricted?weekMatches:weekday.unrestricted?dayMatches:dayMatches||weekMatches;
    return minute.values.has(at.getUTCMinutes())&&hour.values.has(at.getUTCHours())&&month.values.has(at.getUTCMonth()+1)&&calendar;
}
export function validateSchedule(manifest) {
    if(manifest.kind!=='veo-laptop-scheduler-v1'||manifest.maxConcurrent!==1||manifest.databaseJobsEnabled!==false||!Array.isArray(manifest.jobs)||manifest.jobs.length>100)throw Error('Bounded local scheduler manifest required');
    const paths=new Set();
    for(const job of manifest.jobs){
        if(!/^\/api\/cron\/[a-z0-9-]+$/.test(job.path)||paths.has(job.path))throw Error('Unique, fixed local cron endpoints required');paths.add(job.path);
        cronMatches(job.schedule,new Date());
        if(!Number.isInteger(job.timeoutSeconds)||job.timeoutSeconds<1||job.timeoutSeconds>300)throw Error('A bounded job timeout is required');
    }return manifest;
}
/** Persist each admission before sending it. Missed runs are skipped, never bulk replayed. */
export async function runDue({manifest,state,at=new Date(),persist,invoke}) {
    validateSchedule(manifest);if(!manifest.enabled)return {ran:0};
    const minute=Math.floor(at.getTime()/60000);let ran=0;
    for(const job of manifest.jobs){
        if(!job.enabled||!cronMatches(job.schedule,at))continue;
        const previous=state[job.path];
        if(previous?.minute>=minute||previous?.retryAfter>at.getTime())continue;
        state[job.path]={minute,startedAt:at.toISOString(),status:'admitted',failures:previous?.failures||0};await persist(state);
        try {
            const status=await invoke(job);
            if(status<200||status>=300)throw Object.assign(Error('Job failed'),{status});
            state[job.path]={...state[job.path],status:'succeeded',httpStatus:status,finishedAt:new Date().toISOString(),failures:0};
        }catch(error){const failures=(previous?.failures||0)+1;
            state[job.path]={...state[job.path],status:'failed',httpStatus:error.status||null,finishedAt:new Date().toISOString(),failures,
                retryAfter:at.getTime()+Math.min(15*60000,60000*2**Math.min(failures-1,4))};}
        await persist(state);ran++;
    }return {ran};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
    const c=await loadConfig(),manifest=validateSchedule(await readJson(path.join(ROOT,'scheduler.json')));
    if(c.phase!=='production'||!manifest.enabled)throw Error('Production scheduler remains disabled until the migration is accepted');
    if(!process.env.VEO_PRODUCTION_CRON_SECRET||process.env.VEO_PRODUCTION_CRON_SECRET.length<32)throw Error('Private local cron secret required');
    // The exclusive lock prevents two runners, including across Windows task starts.
    const fs=await import('node:fs/promises'),lock=await fs.open(path.join(ROOT,'scheduler.lock'),'wx');
    await lock.writeFile(String(process.pid));
    const file=path.join(ROOT,'scheduler-state.json');let state={};
    try{state=await readJson(file);}catch(error){if(error.code!=='ENOENT')throw error;}
    let stopping=false;
    for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{stopping=true;});
    try{
        while(!stopping){await runDue({manifest,state,persist:value=>writeJson(file,value),invoke:async job=>{
            const response=await fetch(new URL(job.path,c.appOrigin),{headers:{authorization:'Bearer '+process.env.VEO_PRODUCTION_CRON_SECRET},redirect:'error',signal:AbortSignal.timeout(job.timeoutSeconds*1000)});
            await response.body?.cancel();return response.status;
        }});await new Promise(resolve=>setTimeout(resolve,1000));}
    }finally{await lock.close();await fs.unlink(path.join(ROOT,'scheduler.lock'));}
}
