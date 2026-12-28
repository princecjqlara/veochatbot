import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {NextRequest} from 'next/server';
import {GET,POST} from './route';
import {openStudio,sealStudio,studioDefault} from '@/lib/studio-settings';

const mocks=vi.hoisted(()=>({scope:vi.fn(),read:vi.fn(),save:vi.fn(),probe:vi.fn(),projects:vi.fn()}));
vi.mock('@/lib/get-session',()=>({getSessionFromRequest:async()=>({user:{id:'actor'}})}));
vi.mock('@/lib/veo-workspace',()=>({workspaceScope:mocks.scope}));
vi.mock('@/lib/video-project',()=>({productionPages:()=>[]}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:()=>({
    from:()=>({select:()=>({eq:()=>({maybeSingle:mocks.read,not:()=>({limit:mocks.projects})})})}),rpc:mocks.save
})}));
const origin='https://workspace.example',url=studioDefault,other=url.replace(/\/\/[a-z0-9]+\./,'//abcdefghijklmnopqrst.');
const key='fake-test-key'.repeat(3);
const post=(body:object,site=origin)=>POST(new NextRequest(origin+'/api/workspace/studio',{
    method:'POST',headers:{origin:site,'content-type':'application/json'},body:JSON.stringify({url,revision:1,action:'test',...body})
}));
beforeEach(()=>{
    vi.stubEnv('NEXTAUTH_SECRET','test-only'.repeat(5));
    vi.stubGlobal('fetch',mocks.probe);
    mocks.scope.mockResolvedValue({role:'owner',launch_at:'today',user_id:'actor',tenant_id:'tenant',page_ids:[]});
    mocks.read.mockResolvedValue({data:{tenant_id:'tenant',revision:1,url,sealed:sealStudio('tenant',1,{url,key})}});
    mocks.probe.mockImplementation(async()=>Response.json({online:true,version:'1.2.3',runtime:{scriptPromptAvailable:true},
        actions:['create_project','add_reference','create_script','revise_script','create_session','get_assets','import_assets','create_video','revise_video','upload_deliverables']}));
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();vi.resetAllMocks();});
it('denies non-owners and foreign origins before loading credentials',async()=>{
    expect((await post({},'https://other.example')).status).toBe(403);
    mocks.scope.mockResolvedValueOnce({role:'staff',launch_at:'today',user_id:'actor'});
    expect((await GET(new NextRequest(origin))).status).toBe(403);
    expect(mocks.read).not.toHaveBeenCalled();
});
it('never sends saved credentials to a changed URL or returns secrets',async()=>{
    expect((await post({url:other})).status).toBe(400);
    expect((await post({url:url+'?x',key})).status).toBe(400);
    expect(mocks.probe).not.toHaveBeenCalled();
    const response=await post({});
    expect(response.status).toBe(200);
    const data=await response.text();
    expect(data).not.toContain(key);
    expect(data).not.toContain('sealed');
    expect(mocks.save).not.toHaveBeenCalled();
});
it('requires the current revision and blocks moves during production',async()=>{
    expect((await post({action:'save',key,revision:0})).status).toBe(409);
    mocks.projects.mockResolvedValue({data:[{id:'active'}]});
    expect((await post({action:'save',url:other,key})).status).toBe(409);
    expect(mocks.save).not.toHaveBeenCalled();
});
it('reports a concurrent change during the probe without retrying the save',async()=>{
    mocks.save.mockResolvedValue({error:{code:'PT409'}});
    expect((await post({action:'save',key})).status).toBe(409);
    expect(mocks.save).toHaveBeenCalledOnce();
});
it('saves a tested replacement bound to the workspace and next revision',async()=>{
    mocks.save.mockResolvedValue({data:2});
    expect((await post({action:'save',key})).status).toBe(200);
    const row={tenant_id:'tenant',revision:2,url,sealed:mocks.save.mock.calls[0][1].p_sealed,updated_at:''};
    expect(openStudio(row).key).toBe(key);
    expect(()=>openStudio({...row,tenant_id:'another'})).toThrow();
    expect(()=>openStudio({...row,revision:1})).toThrow();
    expect(()=>openStudio({...row,url:other})).toThrow();
});
