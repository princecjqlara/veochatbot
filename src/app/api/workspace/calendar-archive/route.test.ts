import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({ session:vi.fn(),scope:vi.fn(),rpc:vi.fn(),upload:vi.fn(),download:vi.fn() }));
vi.mock('@/lib/get-session', () => ({getSessionFromRequest:m.session}));
vi.mock('@/lib/veo-workspace', () => ({workspaceScope:m.scope,workspaceEnabled:()=>true,uuid:(s:string)=>/^[0-9a-f-]{36}$/.test(s)}));
vi.mock('@/lib/supabase', () => ({getSupabaseAdmin:()=>({rpc:m.rpc,storage:{from:(bucket:string)=>{if(bucket!=='veo-head-calendar-backups') throw Error('Incorrect bucket'); return {upload:m.upload,download:m.download};}}})}));
import { POST } from './route';
const origin='https://example.test';
function request(body?: ArrayBuffer,id?: string,download=false) {
    return POST(new NextRequest(origin+'/api/workspace/calendar-archive'+(download?'?download=1':''),{
        method:'POST',body,headers:{origin,'x-veo-archive':'1',...(id?{'x-archive-id':id}:{})}
    }));
}
beforeEach(()=>{vi.stubEnv('VEO_HISTORY_TRANSFERS_ENABLED','true');
    vi.resetAllMocks();vi.stubEnv('NEXT_PUBLIC_VEO_CALENDAR_ARCHIVE_ENABLED','true');
    vi.stubEnv('NEXTAUTH_SECRET','calendar-test-secret');
    m.session.mockResolvedValue({user:{id:'owner'}});
    m.scope.mockResolvedValue({role:'owner',tenant_id:'tenant',page_ids:['page']});
    m.rpc.mockImplementation(async (_name,args)=>({data:args.p_rows?1:[{message_id:'example'}]}));
    m.upload.mockResolvedValue({});
});
afterEach(()=>{vi.unstubAllEnvs();});
it('exports a saved copy without retiring rows, then commits after backup readback',async()=>{
    const offer=await request(),id=offer.headers.get('x-archive-id')!,bytes=await offer.arrayBuffer();
    expect(await (await request(bytes,id,true)).json()).toEqual({page:'page',rows:[{message_id:'example'}]});
    expect(m.rpc).toHaveBeenCalledTimes(1);
    m.download.mockResolvedValueOnce({data:new Blob(['wrong'])});
    expect((await request(bytes,id)).status).toBe(503);
    expect(m.rpc).toHaveBeenCalledTimes(1);
    m.download.mockResolvedValueOnce({data:new Blob([bytes])});
    expect((await (await request(bytes,id)).json()).archived_rows).toBe(1);
});
it('denies staff before offering any calendar records',async()=>{
    m.scope.mockResolvedValue({role:'member',page_ids:['page']});
    expect((await request()).status).toBe(403);
    expect(m.rpc).not.toHaveBeenCalled();
});

it('can read an existing packet during a pause without accepting a transfer', async()=>{
    const offer=await request(), id=offer.headers.get('x-archive-id')!, bytes=await offer.arrayBuffer();
    vi.stubEnv('NEXT_PUBLIC_VEO_CALENDAR_ARCHIVE_ENABLED', undefined);
    vi.stubEnv('VEO_HISTORY_TRANSFERS_ENABLED', undefined);
    vi.clearAllMocks();
    expect(await (await request()).json()).toEqual({skipped:'disabled'});
    expect(await (await request(bytes,id)).json()).toEqual({skipped:'disabled'});
    expect((await request(undefined,undefined,true)).status).toBe(400);
    expect(m.session).not.toHaveBeenCalled();
    expect(await (await request(bytes,id,true)).json()).toEqual({page:'page',rows:[{message_id:'example'}]});
    m.scope.mockResolvedValue({role:'member',page_ids:['page']});
    expect((await request(bytes,id,true)).status).toBe(403);
    expect(m.rpc).not.toHaveBeenCalled();
    expect(m.upload).not.toHaveBeenCalled();
    expect(m.download).not.toHaveBeenCalled();
});

it('requires fresh server opt-in even if the prior archive control is enabled', async () => {
    vi.stubEnv('VEO_HISTORY_TRANSFERS_ENABLED', undefined);
    expect(await (await request()).json()).toEqual({skipped:'disabled'});
    expect(m.rpc).not.toHaveBeenCalled();
});
