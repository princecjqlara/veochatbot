import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {NextRequest} from 'next/server';
import manifest from '../../../../../scripts/local-cron/jobs.json';
const m=vi.hoisted(()=>({photos:vi.fn(),dispatch:vi.fn(),other:vi.fn()}));
vi.mock('../receipt-photos/route',()=>({GET:m.photos}));
vi.mock('../editor-dispatch/route',()=>({GET:m.dispatch}));
vi.mock('../inquiry-history/route',()=>({GET:m.other}));
vi.mock('../quotas/route',()=>({GET:m.other}));
vi.mock('../incentives/route',()=>({GET:m.other}));
vi.mock('../database-health/route',()=>({GET:m.other}));
vi.mock('../event-archives/route',()=>({GET:m.other}));
vi.mock('../event-archive-cleanup/route',()=>({GET:m.other}));
vi.mock('../exports/route',()=>({GET:m.other}));
vi.mock('../meta-ads-sync/route',()=>({GET:m.other}));
vi.mock('../workspace/route',()=>({GET:m.other}));
vi.mock('../workspace-events/route',()=>({GET:m.other}));
vi.mock('../contact-identities/route',()=>({GET:m.other}));
vi.mock('../contact-profiles/route',()=>({GET:m.other}));
vi.mock('../messaging-auto-tag/route',()=>({GET:m.other}));
vi.mock('../chatbot/route',()=>({GET:m.other}));
import {GET,POST} from './route';
const protocol='veo-cron-batch-v1';
const jobs=['receipt-photos','editor-dispatch'].map((n,i)=>({path:'/api/cron/'+n,runId:`00000000-0000-4000-8000-00000000000${i}`}));
function request(body:unknown={protocol,jobs},authorized=true){return new NextRequest('https://veo.test/api/cron/coordinator',{
 method:'POST',headers:authorized?{authorization:'Bearer test'}:{},body:JSON.stringify(body)});}
async function records(response:Response){return (await response.text()).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));}
beforeEach(()=>{
 vi.resetAllMocks();vi.stubEnv('CRON_SECRET','test');vi.stubEnv('VEO_CRON_COORDINATOR_ENABLED','true');vi.stubEnv('VEO_DATABASE_RECOVERY_MODE','false');vi.stubEnv('VEO_BACKGROUND_PAUSED_UNTIL','');
 m.photos.mockImplementation(async()=>Response.json({ok:true,removed:0}));m.dispatch.mockImplementation(async()=>Response.json({ok:true,offered:1}));m.other.mockImplementation(async()=>Response.json({ok:true}));
});
afterEach(()=>{vi.unstubAllEnvs();});
it('accepts each scheduled job in a batch without rejecting its sibling', async () => {
    for (const { path } of manifest.jobs) {
        const sibling = jobs.find(job => job.path !== path)!;
        const batch = [{ path, runId: '00000000-0000-4000-8000-000000000003' }, sibling];
        const response = await POST(request({ protocol, jobs: batch }));
        expect(response.status, path).toBe(200);
        const results = await records(response);
        expect(results).toHaveLength(2);
        for (const job of batch) {
            expect(results.find(item => item.runId === job.runId)).toMatchObject({ path: job.path, status: 200 });
        }
    }
});
it('authenticates before probing capabilities, parsing batches or invoking work',async()=>{
 expect((await GET(request({},false))).status).toBe(401);expect((await POST(request({},false))).status).toBe(401);expect(m.photos).not.toHaveBeenCalled();
 expect(await (await GET(request())).json()).toEqual({protocol,maxBatch:2});expect(m.photos).not.toHaveBeenCalled();
});
it('rejects unknown paths, arbitrary targets, duplicate claims and oversized batches atomically',async()=>{
 for(const bad of [[],[...jobs,jobs[0]],[jobs[0],jobs[0]],[{...jobs[0],path:'https://evil.test/api/cron/receipt-photos'}],
  [{...jobs[0],path:'/api/cron/coordinator'}],[{...jobs[0],path:'/api/cron/toString'}],[{...jobs[0],runId:'bad'}],[{...jobs[0],path:'/api/cron/workspace?force=true'}],
  [jobs[0],{...jobs[1],runId:jobs[0].runId}]])expect((await POST(request({protocol,jobs:bad}))).status).toBe(400);
 expect(m.photos).not.toHaveBeenCalled();expect(m.dispatch).not.toHaveBeenCalled();
});
it('calls the fixed handlers directly with their own authenticated URL and keeps results independent',async()=>{
 m.dispatch.mockRejectedValueOnce(Error('private detail'));
 const r=await POST(request());expect(r.headers.get('content-type')).toContain('application/x-ndjson');
 const result=await records(r);expect(result).toHaveLength(2);expect(result.find(j=>j.path===jobs[0].path).status).toBe(200);
 expect(result.find(j=>j.path===jobs[1].path)).toMatchObject({status:503,retryAfter:'60'});expect(JSON.stringify(result)).not.toContain('private detail');
 const child=m.photos.mock.calls[0][0];expect(child.nextUrl.pathname).toBe('/api/cron/receipt-photos');expect(child.headers.get('authorization')).toBe('Bearer test');
});
it('streams a fast result while its sibling is still working',async()=>{
 let finish!:(response:Response)=>void;m.photos.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
 const r=await POST(request()),reader=r.body!.getReader();const first=JSON.parse(new TextDecoder().decode((await reader.read()).value));
 expect(first.path).toBe(jobs[1].path);finish(Response.json({ok:true}));await reader.read();expect((await reader.read()).done).toBe(true);
});
it('preserves recovery mode and pause exceptions inside the batch',async()=>{
 vi.stubEnv('VEO_DATABASE_RECOVERY_MODE','true');expect((await records(await POST(request()))).every(v=>v.payload.reason==='database_recovery')).toBe(true);
 expect(m.photos).not.toHaveBeenCalled();vi.stubEnv('VEO_DATABASE_RECOVERY_MODE','false');vi.stubEnv('VEO_BACKGROUND_PAUSED_UNTIL',new Date(Date.now()+600000).toISOString());
 const result=await records(await POST(request()));expect(result.find(v=>v.path===jobs[0].path).status).toBe(200);
 expect(result.find(v=>v.path===jobs[1].path).payload.reason).toBe('temporary_background_pause');expect(m.dispatch).not.toHaveBeenCalled();
});
it('forwards known provider cooldowns and supports an explicit rollback switch',async()=>{
 m.photos.mockResolvedValueOnce(Response.json({ok:false},{status:429,headers:{'retry-after':'180'}}));
 expect((await records(await POST(request()))).find(v=>v.path===jobs[0].path).retryAfter).toBe('180');
 vi.stubEnv('VEO_CRON_COORDINATOR_ENABLED','false');expect((await GET(request())).status).toBe(404);expect((await POST(request())).status).toBe(404);
});
