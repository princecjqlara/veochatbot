import {expect,it,vi} from 'vitest';
import {createCronTransport} from './transport.mjs';
const protocol='veo-cron-batch-v1',origin='https://veo.test',signal=new AbortController().signal;
const jobs=['workspace','database-health'].map((n,i)=>({path:'/api/cron/'+n,runId:String(i+1),timeoutSeconds:35}));
const line=(j,status=200,payload={ok:true})=>JSON.stringify({protocol,path:j.path,runId:j.runId,status,payload})+'\n';
const options=fetcher=>({origin,secret:'test',fetcher,batchEnabled:()=>true,coalesceMs:1});
it('sends two claims in one POST, retaining separate success and retry states',async()=>{
 const fetcher=vi.fn(async()=>new Response(line(jobs[0])+line(jobs[1],503,{ok:false}),{headers:{'content-type':'application/x-ndjson'}}));
 const t=createCronTransport(options(fetcher));const values=await Promise.all(jobs.map(j=>t.invoke(j,signal)));
 expect(fetcher).toHaveBeenCalledTimes(1);expect(JSON.parse(fetcher.mock.calls[0][1].body).jobs).toHaveLength(2);
 expect(values.map(v=>v.status)).toEqual(['succeeded','failed']);
});
it('releases a completed job before its slow sibling finishes and supports split stream chunks',async()=>{
 let stream;const fetcher=vi.fn(async()=>new Response(new ReadableStream({start(c){stream=c;}}),{headers:{'content-type':'application/x-ndjson'}}));
 const t=createCronTransport(options(fetcher));let slowDone=false;const slow=t.invoke(jobs[0],signal).then(v=>{slowDone=true;return v;}),fast=t.invoke(jobs[1],signal);
 await new Promise(r=>setTimeout(r,1));const encoded=new TextEncoder().encode(line(jobs[1]));stream.enqueue(encoded.slice(0,15));stream.enqueue(encoded.slice(15));
 expect((await fast).status).toBe('succeeded');expect(slowDone).toBe(false);
 stream.enqueue(new TextEncoder().encode(line(jobs[0])));stream.close();await slow;
});
it('retains completed results on a broken stream and never retries an uncertain POST individually',async()=>{
 const fetcher=vi.fn(async()=>new Response(line(jobs[0]),{headers:{'content-type':'application/x-ndjson'}}));
 const t=createCronTransport(options(fetcher));const values=await Promise.allSettled(jobs.map(j=>t.invoke(j,signal)));
 expect(values.map(v=>v.status)).toEqual(['fulfilled','rejected']);expect(fetcher).toHaveBeenCalledTimes(1);
});
it('rejects mismatched response identities rather than completing the wrong claim',async()=>{
 const fetcher=vi.fn(async()=>new Response(line({...jobs[0],path:'/api/cron/other'}),{headers:{'content-type':'application/x-ndjson'}}));
 const t=createCronTransport(options(fetcher));expect((await Promise.allSettled(jobs.map(j=>t.invoke(j,signal)))).every(v=>v.status==='rejected')).toBe(true);
});
it('honors a coordinator cooldown and does not fan out after refusal',async()=>{
 const fetcher=vi.fn(async()=>new Response(null,{status:429,headers:{'retry-after':'300'}}));
 const t=createCronTransport(options(fetcher));const values=await Promise.all(jobs.map(j=>t.invoke(j,signal)));
 expect(values.every(v=>v.status==='failed'&&v.retryDelay===300000)).toBe(true);expect(fetcher).toHaveBeenCalledTimes(1);
});
it('uses original protected endpoints until coordinator capability is positively verified',async()=>{
 const fetcher=vi.fn(async()=>Response.json({ok:true})),t=createCronTransport({origin,secret:'test',fetcher});
 await Promise.all(jobs.map(j=>t.invoke(j,signal)));expect(fetcher).toHaveBeenCalledTimes(2);
 expect(fetcher.mock.calls.every(([url])=>url.pathname!=='/api/cron/coordinator')).toBe(true);
});
it('retains a fresh health snapshot when transferring it through a batch',async()=>{
 const time=Date.parse('2026-12-04T00:00:00Z');
 const fetcher=vi.fn(async()=>new Response(line(jobs[0])+line(jobs[1],200,{ok:true,scheduler_work:{version:1,checked_at:new Date(time).toISOString(),ready:{'/api/cron/incentives':false}}}),{headers:{'content-type':'application/x-ndjson'}}));
 const t=createCronTransport({...options(fetcher),now:()=>time}),values=await Promise.all(jobs.map(j=>t.invoke(j,signal)));
 expect(values[1].workHints.ready['/api/cron/incentives']).toBe(false);
});
