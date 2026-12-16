import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {NextRequest} from 'next/server';
import {GET} from './route';

const mock=vi.hoisted(()=>({admin:vi.fn(),process:vi.fn(),capacity:vi.fn()}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:mock.admin}));
vi.mock('@/lib/conversation-export-jobs',()=>({CONVERSATION_EXPORT_BUCKET:'conversation-exports',processConversationExportQueue:mock.process}));
vi.mock('@/lib/veo-storage-health',()=>({requireStorageForOptionalWork:mock.capacity}));
const request=(token='abc')=>new NextRequest('https://veo.test/api/cron/exports',{headers:{authorization:'Bearer '+token}});
const job={id:'job',created_by:'user',storage_prefix:'user/job'};
const files=[{name:'chunk-000000.csv'},{name:'chunk-000001.csv'}];
function setup(row=job){
    const list=vi.fn().mockResolvedValueOnce({data:files}).mockResolvedValue({data:[]});
    const remove=vi.fn().mockResolvedValue({error:null});
    const query:any={};
    for(const name of ['select','lt','eq','or','order','delete'])query[name]=vi.fn(()=>query);
    query.limit=vi.fn(async()=>({data:[row]}));
    query.maybeSingle=vi.fn(async()=>({data:{id:row.id}}));
    mock.admin.mockReturnValue({from:()=>query,storage:{from:()=>({list,remove})}});
    return {list,remove,query};
}
beforeEach(()=>{
    vi.clearAllMocks();vi.stubEnv('CRON_SECRET','abc');vi.stubEnv('VEO_WORKSPACE_ENABLED','true');
    mock.process.mockResolvedValue([]);mock.capacity.mockResolvedValue({});
});
afterEach(()=>{vi.unstubAllEnvs();});
it('rejects an unsigned request before processing or cleanup',async()=>{
    expect((await GET(request(''))).status).toBe(401);
    expect(mock.admin).not.toHaveBeenCalled();expect(mock.process).not.toHaveBeenCalled();
});
it('removes uncheckpointed chunks and verifies an empty prefix before releasing a job',async()=>{
    const {query,list,remove}=setup();
    expect(await (await GET(request())).json()).toMatchObject({removedExpired:1});
    expect(remove).toHaveBeenCalledWith(files.map(f=>'user/job/'+f.name));
    expect(list).toHaveBeenCalledTimes(2);expect(query.delete).toHaveBeenCalledOnce();
});
it.each(['failed','remaining','unexpected','scope'])('retains metadata for a retry on %s',async mode=>{
    const {query,list,remove}=setup(mode==='scope'?{...job,storage_prefix:'other/job'}:job);
    if(mode==='failed')remove.mockResolvedValue({error:{message:'offline'}});
    if(mode==='remaining')list.mockResolvedValue({data:files});
    if(mode==='unexpected')list.mockReset().mockResolvedValue({data:[{name:'other'}]});
    const result=await GET(request());
    expect(result.status).toBe(mode==='remaining'?200:500);
    expect(query.delete).not.toHaveBeenCalled();
    if(mode==='scope'||mode==='unexpected')expect(remove).not.toHaveBeenCalled();
});
it('continues cleanup under storage pressure but defers new files',async()=>{
    const {query}=setup();mock.capacity.mockRejectedValueOnce(Error('pressure'));
    expect((await GET(request())).status).toBe(503);
    expect(query.delete).toHaveBeenCalledOnce();expect(mock.process).not.toHaveBeenCalled();
});
