import { randomUUID } from 'node:crypto';
import { cronMatches } from './expression.mjs';

export function validateJobs(manifest) {
    if(manifest.kind!=='veo-local-cron-jobs-v1'||manifest.timezone!=='UTC'||!Array.isArray(manifest.jobs)||!manifest.jobs.length||manifest.jobs.length>100)throw Error('Local UTC schedules required');
    const seen=new Set();for(const job of manifest.jobs){
        if(!/^\/api\/cron\/[a-z0-9-]+$/.test(job.path)||seen.has(job.path))throw Error('Unique fixed cron paths required');seen.add(job.path);
        cronMatches(job.schedule,new Date());
        if(!Number.isInteger(job.timeoutSeconds)||job.timeoutSeconds<1||job.timeoutSeconds>310)throw Error('Bounded job timeout required');
    }return manifest;
}
export function responseResult(status,payload,retryAfter,now=Date.now()) {
    let delay=0;if(retryAfter){delay=/^\d+$/.test(retryAfter)?Number(retryAfter)*1000:Date.parse(retryAfter)-now;delay=Math.min(3600000,Math.max(0,delay||0));}
    if(status<200||status>=300||payload?.ok===false||payload?.success===false||payload?.error)return {status:'failed',httpStatus:status,retryDelay:delay};
    if(payload?.skipped||payload?.deferred)return {status:'skipped',httpStatus:status,reason:String(payload.reason||payload.skipped||'deferred').slice(0,100),retryDelay:delay||60000};
    return {status:'succeeded',httpStatus:status,retryDelay:0};
}
/** Claims are persisted before I/O. At most two requests run; an active job cannot overlap itself. */
export function createEngine({manifest,state,persist,invoke,clock=()=>new Date(),maxConcurrent=2}) {
    validateJobs(manifest);if(![1,2].includes(maxConcurrent))throw Error('Bounded concurrency required');
    const active=new Map();let tail=Promise.resolve(),stopping=false;
    const flush=()=>{const snapshot=JSON.parse(JSON.stringify(state));tail=tail.then(()=>persist(snapshot));return tail;};
    async function tick(){
        if(stopping)return;
        const at=clock(),minute=Math.floor(at.getTime()/60000);
        const candidates=manifest.jobs.filter(job=>!active.has(job.path)&&cronMatches(job.schedule,at)&&
            (state.jobs[job.path]?.minute??-1)<minute&&(state.jobs[job.path]?.retryAfter||0)<=at.getTime())
            .sort((a,b)=>(state.jobs[a.path]?.minute??-1)-(state.jobs[b.path]?.minute??-1));
        for(const job of candidates){
            if(stopping||active.size>=maxConcurrent)break;
            const prior=state.jobs[job.path],runId=randomUUID();
            state.jobs[job.path]={minute,runId,status:'running',startedAt:at.toISOString(),failures:prior?.failures||0};
            const controller=new AbortController();active.set(job.path,{controller});
            try{await flush();}catch(error){active.delete(job.path);stopping=true;throw error;}
            const work=(async()=>{
                let result;try{result=await invoke(job,controller.signal);}catch{result={status:'failed',httpStatus:null,retryDelay:0};}
                const finished=clock(),failures=result.status==='failed'?(prior?.failures||0)+1:0;
                state.jobs[job.path]={...state.jobs[job.path],...result,finishedAt:finished.toISOString(),failures,
                    retryAfter:finished.getTime()+Math.max(result.retryDelay||0,failures?Math.min(900000,60000*2**Math.min(failures-1,4)):0)};
                await flush();
            })().finally(()=>active.delete(job.path));
            // Observe failures immediately; a failed state write stops further admissions.
            work.catch(()=>{stopping=true;});active.set(job.path,{controller,work});
        }
    }
    return {tick,active,state,get stopped(){return stopping;},async drain(){await Promise.all([...active.values()].map(value=>value.work));await tail;},
        async stop(){stopping=true;for(const value of active.values())value.controller.abort();await this.drain();}};
}
