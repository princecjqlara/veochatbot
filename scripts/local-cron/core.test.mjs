import { describe,it,expect,vi,afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createEngine,responseResult,validateJobs } from './core.mjs';
import { preflight,cloudCronState } from './vercel.mjs';
import { repo } from './config.mjs';
const manifest={kind:'veo-local-cron-jobs-v1',timezone:'UTC',jobs:[{path:'/api/cron/workspace',schedule:'* * * * *',timeoutSeconds:305}]};
afterEach(()=>vi.unstubAllGlobals());
describe('local cron execution',()=>{
    it('persists the admission before making a request and does not repeat the same minute',async()=>{
        const events=[],state={jobs:{}},clock=()=>new Date('2026-12-03T10:00:00Z');
        const runner=createEngine({manifest,state,clock,persist:async snapshot=>events.push(snapshot.jobs['/api/cron/workspace'].status),invoke:async()=>{events.push('request');return {status:'succeeded',httpStatus:200};}});
        await runner.tick();await runner.drain();await runner.tick();await runner.drain();expect(events).toEqual(['running','request','succeeded']);
    });
    it('runs at most two jobs and eventually admits a third without duplicating the first',async()=>{
        const jobs={...manifest,jobs:['one','two','three'].map(name=>({...manifest.jobs[0],path:'/api/cron/'+name}))},pending=[],calls=[],state={jobs:{}};
        const runner=createEngine({manifest:jobs,state,clock:()=>new Date('2026-12-03T10:00:00Z'),persist:async()=>{},invoke:job=>{calls.push(job.path);return new Promise(resolve=>pending.push(resolve));}});
        await runner.tick();expect(runner.active.size).toBe(2);await runner.tick();expect(calls).toHaveLength(2);
        for(const done of pending)done({status:'succeeded',httpStatus:200});await runner.drain();await runner.tick();expect(calls).toHaveLength(3);pending.at(-1)({status:'succeeded',httpStatus:200});await runner.drain();
    });
    it('does not overlap the same job when a request lasts into the next minute',async()=>{
        let now=new Date('2026-12-03T10:00:00Z'),finish;const invoke=vi.fn(()=>new Promise(resolve=>{finish=resolve;}));
        const runner=createEngine({manifest,state:{jobs:{}},clock:()=>now,persist:async()=>{},invoke});await runner.tick();now=new Date('2026-12-03T10:01:00Z');await runner.tick();expect(invoke).toHaveBeenCalledTimes(1);finish({status:'succeeded',httpStatus:200});await runner.drain();
    });
    it('retains durable claims across process restarts instead of replaying uncertain work',async()=>{
        const state={jobs:{'/api/cron/workspace':{minute:Math.floor(Date.parse('2026-12-03T10:00:00Z')/60000),status:'running'}}},invoke=vi.fn();
        const runner=createEngine({manifest,state,clock:()=>new Date('2026-12-03T10:00:20Z'),persist:async()=>{},invoke});await runner.tick();expect(invoke).not.toHaveBeenCalled();
    });
    it('honors Retry-After, backs off failed jobs and does not call skipped work a success',async()=>{
        expect(responseResult(200,{success:true,skipped:true,reason:'database_recovery'}).status).toBe('skipped');
        expect(responseResult(200,{ok:false}).status).toBe('failed');expect(responseResult(503,{},'3600',0).retryDelay).toBe(3600000);
        const state={jobs:{}},invoke=vi.fn(async()=>responseResult(503,{},'120'));
        let now=new Date('2026-12-03T10:00:00Z');const runner=createEngine({manifest,state,clock:()=>now,persist:async()=>{},invoke});
        await runner.tick();await runner.drain();now=new Date('2026-12-03T10:01:00Z');await runner.tick();expect(invoke).toHaveBeenCalledTimes(1);expect(state.jobs['/api/cron/workspace'].status).toBe('failed');
    });
    it('does not send a request when the claim cannot be saved',async()=>{
        const invoke=vi.fn(),runner=createEngine({manifest,state:{jobs:{}},persist:async()=>{throw Error('disk full');},invoke});await expect(runner.tick()).rejects.toThrow('disk full');expect(invoke).not.toHaveBeenCalled();expect(runner.stopped).toBe(true);
    });
    it('waits when Vercel disables the website and sends no cron requests',async()=>{
        const fetcher=vi.fn(async()=>new Response('',{status:402,headers:{'x-vercel-error':'DEPLOYMENT_DISABLED'}}));vi.stubGlobal('fetch',fetcher);
        expect(await preflight({mode:'https-vercel'})).toEqual({ready:false,reason:'DEPLOYMENT_DISABLED',httpStatus:402});expect(fetcher).toHaveBeenCalledTimes(1);expect(String(fetcher.mock.calls[0][0])).toContain('/api/auth/providers');
    });
    it('requires positive evidence that the cloud schedules are removed or disabled',()=>{
        const active={crons:{definitions:[{path:'/api/cron/chatbot',schedule:'* * * * *'}],enabledAt:100,disabledAt:null}};
        expect(cloudCronState(active).cloudEnabled).toBe(true);expect(cloudCronState({crons:{definitions:active.crons.definitions}}).cloudEnabled).toBe(true);
        expect(cloudCronState({crons:{...active.crons,disabledAt:200}}).cloudEnabled).toBe(false);
        expect(cloudCronState({crons:{definitions:[]}}).cloudEnabled).toBe(false);expect(()=>cloudCronState({})).toThrow('unknown');
        expect(cloudCronState({crons:{...active.crons,disabledAt:50}}).cloudEnabled).toBe(true);
    });
    it('refuses arbitrary URLs, duplicate paths, or unbounded timeouts',()=>{
        for(const jobs of [[{...manifest.jobs[0],path:'https://evil.test/send'}],[manifest.jobs[0],manifest.jobs[0]],[{...manifest.jobs[0],timeoutSeconds:99999}]])expect(()=>validateJobs({...manifest,jobs})).toThrow();
    });
    it('preserves all fourteen schedules and removes the Vercel scheduling requirement',async()=>{
        const jobs=validateJobs(JSON.parse(await fs.readFile(path.join(repo,'scripts/local-cron/jobs.json'),'utf8'))),vercel=JSON.parse(await fs.readFile(path.join(repo,'vercel.json'),'utf8'));
        expect(jobs.jobs).toHaveLength(14);expect(vercel.crons).toEqual([]);
        for(const job of jobs.jobs){
            const file=path.join(repo,'src/app',job.path,'route.ts');
            try{expect((await fs.stat(file)).isFile()).toBe(true);}catch(error){if(error.code!=='ENOENT'||!job.optional)throw error;}
        }
        expect(jobs.jobs.find(job=>job.path==='/api/cron/chatbot').schedule).toBe('* * * * *');
        expect(jobs.jobs.find(job=>job.path==='/api/cron/inquiry-history').schedule).toBe('3-59/10 * * * *');
    });
});
