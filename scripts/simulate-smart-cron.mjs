// Pure in-memory 24-hour scheduling model: no network, database or job handlers.
import fs from 'node:fs/promises';
import {createEngine} from './local-cron/core.mjs';
import {createCronTransport} from './local-cron/transport.mjs';
import {cronMatches} from './local-cron/expression.mjs';
const manifest=JSON.parse(await fs.readFile('scripts/local-cron/jobs.json','utf8'));
const begin=Date.parse('2026-12-04T00:00:00Z');
let oldDaily=0;for(let i=0;i<1440;i++)for(const j of manifest.jobs)if(cronMatches(j.schedule,new Date(begin+i*60000)))oldDaily++;
async function simulate(eventsReady){
 let now=begin,executions=0;const perJob={},state={jobs:{}};
 const transport=createCronTransport({origin:'https://simulation.invalid',secret:'unused',batchEnabled:()=>true,coalesceMs:0,now:()=>now,fetcher:async(_url,options)=>{
  const body=JSON.parse(options.body),lines=body.jobs.map(job=>{
   executions++;perJob[job.path]=(perJob[job.path]||0)+1;
   const payload=job.path==='/api/cron/database-health'?{ok:true,scheduler_work:{version:1,checked_at:new Date(now).toISOString(),ready:{
    '/api/cron/incentives':false,'/api/cron/receipt-photos':false,'/api/cron/workspace-events':eventsReady,'/api/cron/chatbot':false}}}:{ok:true};
   return JSON.stringify({protocol:body.protocol,...job,status:200,payload});
  });return new Response(lines.join('\n')+'\n',{headers:{'content-type':'application/x-ndjson'}});
 }});
 const engine=createEngine({manifest,state,clock:()=>new Date(now),persist:async()=>{},invoke:(job,signal,claim)=>transport.invoke({...job,runId:claim.runId},signal)});
 for(let minute=0;minute<1440;minute++){
  now=begin+minute*60000;
  for(let wave=0;wave<20;wave++){const before=executions;await engine.tick();await engine.drain();if(executions===before)break;}
 }
 return {scenario:eventsReady?'Events continually pending; incentive and photo queues empty':'All three probed queues empty',dailyHttpJobRequests:transport.stats.requests,
  dailyHandlerExecutions:executions,modeled30DayHttpJobRequests:transport.stats.requests*30,perJob,transport:transport.stats};
}
const scenarios=[await simulate(true),await simulate(false)];
const result={at:new Date().toISOString(),simulationOnly:true,realRequests:0,oldDailyJobRequests:oldDaily,old30DayJobRequests:oldDaily*30,
 currentBeforeThisChange30DayJobRequests:300240,oldVerificationRequests30Days:259200,newVerificationRequests30Days:25920,
 scenarios:scenarios.map(s=>({...s,jobRequestReductionVsOriginalPercent:Math.round((1-s.modeled30DayHttpJobRequests/(oldDaily*30))*1000)/10})),
 assumptions:['All handlers finish quickly and successfully','Paired jobs share a request; long-running jobs can reduce batching opportunities','Incentive and cleanup queues empty; disabled chatbot; event backlog varied by scenario','Counts exclude user traffic, webhook arrivals, external integrations and dashboards','This is a model, not live usage or a whole-system CPU measurement']};
await fs.writeFile('.vercel/smart-cron-simulation.json',JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({...result,scenarios:result.scenarios.map(({perJob,...s})=>s)},null,2));
