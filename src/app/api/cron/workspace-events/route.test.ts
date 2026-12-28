import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {NextRequest} from 'next/server';
import fs from 'node:fs';
const m=vi.hoisted(()=>({rpc:vi.fn(),events:vi.fn(),identity:vi.fn(),job:vi.fn((_name:any,fn:any)=>fn())}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:()=>({rpc:m.rpc})}));
vi.mock('@/lib/veo-events',()=>({processWorkspaceEvents:m.events}));
vi.mock('@/lib/veo-automatic-contact-sync',()=>({syncAutomaticContactIdentities:m.identity}));
vi.mock('@/lib/background-run',()=>({runBackgroundJob:m.job}));
vi.mock('@/app/api/facebook/webhook/route',()=>({POST:vi.fn()}));
import {GET} from './route';
import {GET as identities} from '../contact-identities/route';
beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-11-24T00:01:00Z'));});
afterEach(()=>{vi.clearAllMocks();vi.unstubAllEnvs();vi.restoreAllMocks();});
const request=(auth=true)=>new NextRequest('https://veo.test/api/cron/workspace-events',{headers:auth?{Authorization:'Bearer cron'}:{}});
it('requires authentication before either collector touches the database',async()=>{
 vi.stubEnv('CRON_SECRET','cron');expect((await GET(request(false))).status).toBe(401);expect((await identities(request(false))).status).toBe(401);expect(m.rpc).not.toHaveBeenCalled();expect(m.identity).not.toHaveBeenCalled();
});
it('processes live events independently of salary and planning and starts by recovering client identities',async()=>{
 vi.stubEnv('CRON_SECRET','cron');vi.stubEnv('VEO_WORKSPACE_ENABLED','true');m.rpc.mockResolvedValue({data:12});m.events.mockResolvedValue(200);
 const r=await GET(request());expect(await r.json()).toEqual({ok:true,contacts_recovered:12,processed:200});
 expect(m.rpc).toHaveBeenCalledWith('veo_recover_queued_contact_identities',{p_limit:100});expect(m.events).toHaveBeenCalledWith(expect.any(Function),'https://veo.test',140000,{maxEvents:1000});
 expect(m.rpc.mock.invocationCallOrder[0]).toBeLessThan(m.events.mock.invocationCallOrder[0]);
});
it('drains live messages on other minutes without running another identity safety scan',async()=>{
 vi.stubEnv('CRON_SECRET','cron');vi.stubEnv('VEO_WORKSPACE_ENABLED','true');vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-11-24T00:02:00Z'));m.events.mockResolvedValue(20);
 const r=await GET(request());expect(await r.json()).toEqual({ok:true,contacts_recovered:0,processed:20});expect(m.rpc).not.toHaveBeenCalled();expect(m.events).toHaveBeenCalledOnce();
});
it('keeps live collection every minute and staggers background identity imports every fifteen minutes',()=>{
 const config=JSON.parse(fs.readFileSync('scripts/local-cron/jobs.json','utf8'));
 expect(config.jobs).toContainEqual(expect.objectContaining({path:'/api/cron/workspace-events',schedule:'* * * * *'}));
 expect(config.jobs).toContainEqual(expect.objectContaining({path:'/api/cron/contact-identities',schedule:'9-59/15 * * * *'}));
});

it.each(['false','true'])('keeps Core running when owner recovery fails with Database 3 reads %s',async(third)=>{
 vi.stubEnv('CRON_SECRET','cron');vi.stubEnv('VEO_WORKSPACE_ENABLED','true');vi.stubEnv('VEO_CONVERSATION_ROUTING','true');
 vi.stubEnv('VEO_SHARD_03_READS',third);
 m.rpc.mockImplementation(async(name:string)=>name==='veo_recover_queued_contact_identities'?{data:0}:{error:true});
 m.events.mockResolvedValue(2);
 expect(await (await GET(request())).json()).toEqual({ok:true,contacts_recovered:0,processed:2,recovery:{unavailable:true}});
 expect(m.rpc).toHaveBeenNthCalledWith(1,'veo_recoverable_routes',{p_owner:expect.any(String)});
 expect(m.rpc).toHaveBeenLastCalledWith('veo_recover_queued_contact_identities',{p_limit:100});
 expect(m.events).toHaveBeenCalledTimes(1);
});
