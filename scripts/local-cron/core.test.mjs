import { describe,it,expect,vi,afterEach } from 'vitest';
// Project/domain tests exercise verification, not a developer's Windows login.
vi.mock('./credentials.mjs',()=>({credential:async()=>'test-vercel-token'}));
import fs from 'node:fs/promises';
import path from 'node:path';
import { createEngine,responseResult,validateJobs } from './core.mjs';
import { preflight,cloudCronState,verifyDomain } from './vercel.mjs';
import { repo,PUBLIC_ORIGIN,validateConfig,migrateOrigin } from './config.mjs';
const manifest={kind:'veo-local-cron-jobs-v1',timezone:'UTC',jobs:[{path:'/api/cron/workspace',schedule:'* * * * *',timeoutSeconds:305}]};
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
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
    it('rechecks a disabled chatbot twelve times per hour while enabled work keeps its minute cadence',async()=>{
        const jobs={...manifest,jobs:['disabled','enabled'].map(name=>({...manifest.jobs[0],path:'/api/cron/'+name}))};
        let now=new Date('2026-12-04T00:00:00Z');const calls={disabled:0,enabled:0};
        const runner=createEngine({manifest:jobs,state:{jobs:{}},clock:()=>now,persist:async()=>{},invoke:async job=>{
            const name=job.path.split('/').at(-1);calls[name]++;
            return name==='disabled'?responseResult(200,{success:true,skipped:true,reason:'workspace_mode'},null,now.getTime()):responseResult(200,{success:true},null,now.getTime());
        }});
        for(let minute=0;minute<60;minute++){await runner.tick();await runner.drain();now=new Date(now.getTime()+60000);}
        expect(calls).toEqual({disabled:12,enabled:60});
        expect(responseResult(200,{skipped:true,reason:'already_running'}).retryDelay).toBe(60000);
        expect(responseResult(200,{skipped:true,reason:'workspace_mode'},'600').retryDelay).toBe(600000);
    });
    it('keeps failed health collection within the three-minute freshness window without overriding provider cooldowns',async()=>{
        const jobs={...manifest,jobs:[{path:'/api/cron/database-health',schedule:'* * * * *',timeoutSeconds:35,maxBackoffSeconds:60}]};
        const state={jobs:{}};let now=new Date('2026-12-03T10:00:00Z');
        const invoke=vi.fn(async()=>responseResult(503,{ok:false},null,now.getTime()));
        const runner=createEngine({manifest:jobs,state,clock:()=>now,persist:async()=>{},invoke});
        for(let i=0;i<8;i++){
            await runner.tick();await runner.drain();
            expect(state.jobs[jobs.jobs[0].path].retryAfter-now.getTime()).toBe(60000);
            now=new Date(now.getTime()+60000);
        }
        expect(invoke).toHaveBeenCalledTimes(8);
        invoke.mockResolvedValueOnce(responseResult(429,{},'300',now.getTime()));
        await runner.tick();await runner.drain();expect(state.jobs[jobs.jobs[0].path].retryAfter-now.getTime()).toBe(300000);
        expect(responseResult(200,{ok:true,healthy:false,status:'critical'}).status).toBe('succeeded');
    });
    it('shortens an old persisted health backoff after reload while preserving a known provider deadline',async()=>{
        const jobs={...manifest,jobs:[{path:'/api/cron/database-health',schedule:'* * * * *',timeoutSeconds:35,maxBackoffSeconds:60}]};
        const finished=Date.parse('2026-12-04T00:00:00Z');
        for(const provider of [0,300000]){
            let now=new Date(finished+60000);
            const state={jobs:{[jobs.jobs[0].path]:{status:'failed',minute:Math.floor(finished/60000),finishedAt:new Date(finished).toISOString(),retryDelay:provider,retryAfter:finished+900000}}};
            const invoke=vi.fn(async()=>responseResult(200,{ok:true}));
            const runner=createEngine({manifest:jobs,state,clock:()=>now,persist:async()=>{},invoke});
            await runner.tick();await runner.drain();expect(invoke).toHaveBeenCalledTimes(provider?0:1);
            if(provider){now=new Date(finished+provider);await runner.tick();await runner.drain();expect(invoke).toHaveBeenCalledOnce();}
        }
    });
    it('waits when Vercel disables the website and sends no cron requests',async()=>{
        const fetcher=vi.fn(async()=>new Response('',{status:402,headers:{'x-vercel-error':'DEPLOYMENT_DISABLED'}}));vi.stubGlobal('fetch',fetcher);
        expect(await preflight({mode:'https-vercel',publicOrigin:PUBLIC_ORIGIN,targetOrigin:PUBLIC_ORIGIN})).toEqual({ready:false,reason:'DEPLOYMENT_DISABLED',httpStatus:402});expect(fetcher).toHaveBeenCalledTimes(1);expect(String(fetcher.mock.calls[0][0])).toBe('https://veoworkspace2.vercel.app/api/auth/providers');
    });
    it('migrates the old domain only while stopped and retains private credentials',()=>{
        const c={kind:'veo-local-cron-v1',instance:'11111111-1111-4111-8111-111111111111',enabled:false,mode:'https-vercel',
            publicOrigin:'https://veochatbot-veo.vercel.app',targetOrigin:'https://veochatbot-veo.vercel.app',project:{projectId:'prj_previous',orgId:'team_previous',projectName:'veochatbot-veo'},
            controlSecret:'a'.repeat(64),cronSecret:'b'.repeat(32),lockPort:35552};
        expect(()=>validateConfig(c)).toThrow();expect(()=>migrateOrigin({...c,enabled:true})).toThrow('Stop local cron');
        const updated=migrateOrigin(c);expect(updated.targetOrigin).toBe('https://veoworkspace2.vercel.app');expect(updated.cronSecret).toBe(c.cronSecret);expect(updated.project.projectId).toBe(c.project.projectId);
        expect(()=>validateConfig({...updated,project:{...c.project,projectName:'veosystem'}})).not.toThrow();
    });
    it('waits on the new auth configuration error and does not touch job endpoints',async()=>{
        const fetcher=vi.fn(async()=>new Response('{}',{status:500}));vi.stubGlobal('fetch',fetcher);
        expect(await preflight({mode:'https-vercel',publicOrigin:PUBLIC_ORIGIN,targetOrigin:PUBLIC_ORIGIN})).toEqual({ready:false,reason:'AUTH_ENDPOINT_UNAVAILABLE',httpStatus:500});
        expect(fetcher).toHaveBeenCalledTimes(1);
    });
    it('does not authorize the new domain using an accessible but different project',async()=>{
        const project={projectId:'prj_previous',orgId:'team_previous',projectName:'veochatbot'};
        const fetcher=vi.fn(async input=>{
            const url=new URL(input);
            if(url.hostname==='veoworkspace2.vercel.app')return new Response('{}');
            expect(url.searchParams.get('teamId')).toBe(project.orgId);
            return new Response(JSON.stringify(url.pathname.endsWith('/domains')?{domains:[{name:'veochatbot.vercel.app'}]}:
                {projects:[{id:project.projectId,name:project.projectName,accountId:project.orgId,crons:{definitions:[]}}]}));
        });vi.stubGlobal('fetch',fetcher);
        expect(await preflight({mode:'https-vercel',publicOrigin:PUBLIC_ORIGIN,targetOrigin:PUBLIC_ORIGIN,project})).toEqual({ready:false,reason:'PROJECT_DOMAIN_MISMATCH'});
        expect(fetcher).toHaveBeenCalledTimes(3);expect(fetcher.mock.calls[0][1].headers).toBeUndefined();
    });
    it('verifies production domain ownership across pages and excludes preview or redirect domains',async()=>{
        const project={projectId:'prj_new',orgId:'team_new',projectName:'veosystem'},hostname=new URL(PUBLIC_ORIGIN).hostname;
        const fetcher=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({domains:[
            {name:hostname,gitBranch:'preview'}, {name:hostname,redirect:'other.example'}, {name:hostname,customEnvironmentId:'env_staging'}
        ],pagination:{next:123}}))).mockResolvedValueOnce(new Response(JSON.stringify({domains:[{name:hostname,gitBranch:null,redirect:null,customEnvironmentId:null}]})));
        vi.stubGlobal('fetch',fetcher);expect(await verifyDomain(project,PUBLIC_ORIGIN)).toBe(true);expect(fetcher).toHaveBeenCalledTimes(2);
        const url=new URL(fetcher.mock.calls[1][0]);expect(url.pathname).toBe('/v9/projects/prj_new/domains');expect(url.searchParams.get('teamId')).toBe('team_new');expect(url.searchParams.get('until')).toBe('123');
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
    it('keeps all recurring jobs external and lets each handler finish before the runner times out',async()=>{
        const jobs=validateJobs(JSON.parse(await fs.readFile(path.join(repo,'scripts/local-cron/jobs.json'),'utf8'))),vercel=JSON.parse(await fs.readFile(path.join(repo,'vercel.json'),'utf8'));
        expect(jobs.jobs).toHaveLength(16);expect(vercel.crons).toEqual([]);
        expect(jobs.jobs.find(job=>job.path==='/api/cron/exports')).toMatchObject({schedule:'8-59/10 * * * *',timeoutSeconds:305});
        for(const job of jobs.jobs){
            const file=path.join(repo,'src/app',job.path,'route.ts');
            const source = await fs.readFile(file, 'utf8');
            const duration = Number(source.match(/export const maxDuration\s*=\s*(\d+)/)?.[1]);
            expect(duration, job.path).toBeGreaterThan(0);
            expect(job.timeoutSeconds, job.path).toBeGreaterThan(duration);
            const override = vercel.functions?.['src/app' + job.path + '/route.ts']?.maxDuration;
            if (override !== undefined) expect(override, job.path).toBe(duration);
        }
        expect(jobs.jobs.find(job=>job.path==='/api/cron/chatbot').schedule).toBe('* * * * *');
        expect(jobs.jobs.find(job=>job.path==='/api/cron/event-archives')).toMatchObject({schedule:'17 * * * *',optional:true});
        expect(jobs.jobs.find(job=>job.path==='/api/cron/event-archive-cleanup')).toMatchObject({schedule:'47 * * * *',optional:true});
        expect(jobs.jobs.find(job=>job.path==='/api/cron/inquiry-history').schedule).toBe('3-59/10 * * * *');
    });
});
