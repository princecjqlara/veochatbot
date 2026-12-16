import {expect,it,vi} from 'vitest';
import {workHints,workIsDue,HINT_PATHS} from './work-hints.mjs';
import {createEngine,responseResult} from './core.mjs';
const at=Date.parse('2026-12-04T10:00:00Z');
const snapshot=(ready,when=at)=>({scheduler_work:{version:1,checked_at:new Date(when).toISOString(),ready}});
it('accepts explicit fresh empty hints only for declared queues, with automatic expiration',()=>{
 const state={workHints:workHints(snapshot(Object.fromEntries(HINT_PATHS.map(p=>[p,false]))),at)};
 expect(workIsDue(state,'/api/cron/incentives',at+74999)).toBe(false);
 expect(workIsDue(state,'/api/cron/incentives',at+75000)).toBe(true);
 expect(workIsDue(state,'/api/cron/workspace',at)).toBe(true);
 expect(workHints(snapshot({},at-75000),at)).toBeNull();expect(workHints(snapshot({},at+5001),at)).toBeNull();
 expect(workHints(snapshot({'/api/cron/incentives':'false','/api/cron/workspace':false}),at).ready).toEqual({});
});
it('always polls on missing, malformed or expired hints instead of interpreting failure as empty',()=>{
 for(const hint of [null,{}, {ready:{'/api/cron/incentives':false},expiresAt:at+75000},
  {checkedAt:at,expiresAt:at+90000,ready:{'/api/cron/incentives':false}}]) expect(workIsDue({workHints:hint},'/api/cron/incentives',at)).toBe(true);
});
it('leaves an empty job unclaimed and discovers newly ready work on the next health snapshot',async()=>{
 let now=at;const state={jobs:{}},calls=[];
 const manifest={kind:'veo-local-cron-jobs-v1',timezone:'UTC',jobs:['database-health','incentives'].map(name=>({path:'/api/cron/'+name,schedule:'* * * * *',timeoutSeconds:35}))};
 const runner=createEngine({manifest,state,maxConcurrent:1,clock:()=>new Date(now),persist:async()=>{},invoke:async job=>{
  calls.push(job.path);return responseResult(200,job.path.endsWith('database-health')?snapshot({'/api/cron/incentives':now>=at+60000},now):{queued:1},null,now);
 }});
 await runner.tick();await runner.drain();await runner.tick();expect(calls).toEqual(['/api/cron/database-health']);expect(state.jobs['/api/cron/incentives']).toBeUndefined();
 now+=60000;await runner.tick();await runner.drain();await runner.tick();await runner.drain();expect(calls.at(-1)).toBe('/api/cron/incentives');
});
it('restores normal polling after a health failure without trusting another handler to suppress work',async()=>{
 const state={jobs:{},workHints:workHints(snapshot({'/api/cron/incentives':false}),at)};
 const manifest={kind:'veo-local-cron-jobs-v1',timezone:'UTC',jobs:[{path:'/api/cron/database-health',schedule:'* * * * *',timeoutSeconds:35}]};
 const runner=createEngine({manifest,state,clock:()=>new Date(at),persist:async()=>{},invoke:async()=>responseResult(503,{ok:false,...snapshot({'/api/cron/chatbot':false})},null,at)});
 await runner.tick();await runner.drain();expect(state.workHints).toBeUndefined();
});
