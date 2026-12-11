import {afterEach,expect,it,vi} from 'vitest';
vi.mock('./credentials.mjs',()=>({credential:async()=>'test'}));
import {preflight} from './vercel.mjs';
import {PUBLIC_ORIGIN} from './shared.mjs';
const c={publicOrigin:PUBLIC_ORIGIN,targetOrigin:PUBLIC_ORIGIN,mode:'https-vercel',cronSecret:'private',project:{projectId:'prj_test',projectName:'test',orgId:'team_test'}};
function responses(capability){return vi.fn(async input=>{
 const url=new URL(input);
 if(url.pathname==='/api/cron/coordinator')return capability();
 if(url.pathname==='/api/auth/providers')return Response.json({credentials:{}});
 if(url.pathname==='/v9/projects')return Response.json({projects:[{id:'prj_test',name:'test',accountId:'team_test',crons:{definitions:[]}}]});
 if(url.pathname==='/v9/projects/prj_test/domains')return Response.json({domains:[{name:new URL(PUBLIC_ORIGIN).hostname}]});
 throw Error('Unexpected request');
});}
afterEach(()=>{vi.unstubAllGlobals();});
it('combines website availability and coordinator capability in one read-only probe',async()=>{
 const fetcher=responses(()=>Response.json({protocol:'veo-cron-batch-v1',maxBatch:2}));vi.stubGlobal('fetch',fetcher);
 expect(await preflight(c,{coordinator:true})).toMatchObject({ready:true,coordinator:true,cloudSchedules:0});expect(fetcher).toHaveBeenCalledTimes(3);
 expect(fetcher.mock.calls.some(([url])=>String(url).includes('/api/auth/providers'))).toBe(false);
});
it('uses old endpoints only after a verified missing coordinator, without invoking jobs to detect support',async()=>{
 const fetcher=responses(()=>new Response(null,{status:404}));vi.stubGlobal('fetch',fetcher);
 expect(await preflight(c,{coordinator:true})).toMatchObject({ready:true,coordinator:false});expect(fetcher).toHaveBeenCalledTimes(4);
 expect(fetcher.mock.calls.every(([,options])=>!options?.method||options.method==='GET')).toBe(true);
});
it('closes admission on a coordinator authentication or availability failure',async()=>{
 for(const status of [401,403,503]){const fetcher=responses(()=>new Response(null,{status}));vi.stubGlobal('fetch',fetcher);
  expect(await preflight(c,{coordinator:true})).toMatchObject({ready:false,httpStatus:status});expect(fetcher).toHaveBeenCalledTimes(1);}
});
it('does not trust an unexpected protocol as permission to run a batch',async()=>{
 vi.stubGlobal('fetch',responses(()=>Response.json({protocol:'unknown',maxBatch:100})));
 await expect(preflight(c,{coordinator:true})).rejects.toThrow('Unknown coordinator protocol');
});
