import {beforeEach, afterEach, expect, it, vi} from 'vitest';
import {NextRequest} from 'next/server';
const m=vi.hoisted(()=>({session:vi.fn(),scope:vi.fn(),rpc:vi.fn(),run:vi.fn()}));
vi.mock('@/lib/get-session',()=>({getSessionFromRequest:m.session}));
vi.mock('@/lib/veo-workspace',()=>({workspaceScope:m.scope, workspaceEnabled:()=>true, uuid:(s:string)=>/^[a-f0-9-]{36}$/.test(s)}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:()=>({rpc:m.rpc})}));
vi.mock('@/lib/veo-event-archive-worker.mjs',()=>({runEventArchive:m.run}));
import {POST} from './route';
const origin='https://veoworkspace.vercel.app',id='00000000-0000-4000-8000-000000000001';
function post(bytes?:ArrayBuffer, originHeader=origin) {
    return POST(new NextRequest(origin+'/api/workspace/browser-archive',{method:'POST',body:bytes,
        headers:{origin:originHeader,'x-veo-archive':'1',...(bytes?{'x-archive-id':id}:{})}}));
}
beforeEach(()=>{vi.stubEnv('VEO_HISTORY_TRANSFERS_ENABLED','true');
    vi.resetAllMocks();vi.stubEnv('NEXT_PUBLIC_VEO_BROWSER_EVENT_ARCHIVE_ENABLED','true');vi.stubEnv('NEXTAUTH_SECRET','browser-integration-fixture');
    m.session.mockResolvedValue({user:{id:'head'}});m.scope.mockResolvedValue({role:'owner',tenant_id:'tenant'});
    m.rpc.mockImplementation(async (name:string)=>({data:name==='veo_can_page'?true:{metrics_fresh:true,resource_metrics_fresh:true}}));
    m.run.mockImplementation(async(_db,options)=>({archived_rows:await options.beforeCommit({id,tenant_id:'tenant',page_id:'page'},Buffer.from('fixture archive'))?1:0}));
});
afterEach(() => { vi.unstubAllEnvs(); });
it('verifies the exact returned packet; corrupt bytes get a replacement before retirement',async()=>{
    const offer=await post();expect(offer.headers.get('X-Archive-Id')).toBe(id);
    const bytes=await offer.arrayBuffer();expect(Buffer.from(bytes).includes('fixture archive')).toBe(false);
    const response=await post(bytes);expect(await response.json()).toMatchObject({archived_rows:1});
    new Uint8Array(bytes)[15]^=1;expect((await post(bytes)).headers.get('X-Archive-Id')).toBe(id);
});
it('rejects anonymous, non-Head and cross-origin requests before accessing storage',async()=>{
    expect((await post(undefined,'https://example.test')).status).toBe(403);
    m.session.mockResolvedValueOnce(null);expect((await post()).status).toBe(401);
    m.scope.mockResolvedValueOnce({role:'manager',tenant_id:'tenant'});expect((await post()).status).toBe(403);
    expect(m.run).not.toHaveBeenCalled();
});
it('withholds the archive when Page access is revoked',async()=>{
    m.rpc.mockImplementation(async(name:string)=>({data:name==='veo_can_page'?false:{metrics_fresh:true,resource_metrics_fresh:true}}));
    const denied=await post();expect(denied.status).toBe(503);expect(denied.headers.has('X-Archive-Id')).toBe(false);
});

it('accepts an empty streamed poll and rejects unidentified bytes', async () => {
    for (const [body, status] of [[new Uint8Array(0), 200], [new Uint8Array([1]), 400]] as const) {
        const request = new NextRequest(origin+'/api/workspace/browser-archive', {method:'POST',body,
            headers:{origin,'x-veo-archive':'1'}});
        expect((await POST(request)).status).toBe(status);
    }
});

it('pauses both offers and pending receipts before any worker, session or database work', async()=>{
    vi.stubEnv('NEXT_PUBLIC_VEO_BROWSER_EVENT_ARCHIVE_ENABLED', undefined);
    for(const body of [undefined, new ArrayBuffer(32)]) {
        expect(await (await post(body)).json()).toEqual({skipped:'disabled'});
    }
    expect(m.session).not.toHaveBeenCalled();
    expect(m.rpc).not.toHaveBeenCalled();
    expect(m.run).not.toHaveBeenCalled();
});

it('requires fresh server opt-in even if the prior archive control is enabled', async () => {
    vi.stubEnv('VEO_HISTORY_TRANSFERS_ENABLED', undefined);
    expect(await (await post()).json()).toEqual({skipped:'disabled'});
    expect(m.rpc).not.toHaveBeenCalled();
});
