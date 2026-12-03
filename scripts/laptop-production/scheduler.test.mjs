import { describe,it,expect } from 'vitest';
import { cronMatches,validateSchedule,runDue } from './scheduler.mjs';
const at=new Date('2026-12-03T08:03:00Z');
const manifest={kind:'veo-laptop-scheduler-v1',enabled:true,maxConcurrent:1,databaseJobsEnabled:false,jobs:[{path:'/api/cron/inquiry-history',schedule:'3-59/10 * * * *',enabled:true,timeoutSeconds:90}]};
describe('laptop job scheduling',()=>{
    it('matches the existing UTC minute expressions and hour/day lists',()=>{
        expect(cronMatches('3-59/10 * * * *',at)).toBe(true);expect(cronMatches('3-59/10 * * * *',new Date('2026-12-03T08:04:00Z'))).toBe(false);
        expect(cronMatches('3 8 3 12 0',at)).toBe(true);expect(cronMatches('3 8 * * 4',at)).toBe(true);expect(cronMatches('3 8 * * 7',at)).toBe(false);
    });
    it('rejects invalid expressions and paths rather than invoking arbitrary URLs',()=>{
        for(const cron of ['* * * *','*/0 * * * *','60 * * * *','* * 0 * *','3 8 * * MON'])expect(()=>cronMatches(cron,at)).toThrow();
        expect(()=>validateSchedule({...manifest,jobs:[{...manifest.jobs[0],path:'https://api.example.com/send'}]})).toThrow();
        expect(()=>validateSchedule({...manifest,databaseJobsEnabled:true})).toThrow();
    });
    it('persists admission before invoking a due job and does not duplicate it in the same minute',async()=>{
        const state={},events=[];const options={manifest,state,at,persist:async value=>events.push(value['/api/cron/inquiry-history'].status),invoke:async()=>{events.push('invoke');return 200;}};
        expect(await runDue(options)).toEqual({ran:1});expect(events).toEqual(['admitted','invoke','succeeded']);expect(await runDue(options)).toEqual({ran:0});
    });
    it('retains failure state and backs off without reporting success',async()=>{
        const state={};await runDue({manifest,state,at,persist:async()=>{},invoke:async()=>503});
        expect(state['/api/cron/inquiry-history'].status).toBe('failed');expect(state['/api/cron/inquiry-history'].failures).toBe(1);expect(state['/api/cron/inquiry-history'].retryAfter).toBeGreaterThan(at.getTime());
    });
    it('makes no requests when the manifest or job is disabled',async()=>{
        const invoke=async()=>{throw Error('Must not execute');};
        expect(await runDue({manifest:{...manifest,enabled:false},state:{},at,persist:async()=>{},invoke})).toEqual({ran:0});
        expect(await runDue({manifest:{...manifest,jobs:manifest.jobs.map(job=>({...job,enabled:false}))},state:{},at,persist:async()=>{},invoke})).toEqual({ran:0});
    });
});
