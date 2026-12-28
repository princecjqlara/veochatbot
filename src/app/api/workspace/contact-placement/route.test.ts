import {expect,it,vi} from 'vitest';
import {NextRequest} from 'next/server';
import {GET} from './route';
const m=vi.hoisted(()=>({session:vi.fn(),rpc:vi.fn()}));
vi.mock('@/lib/get-session',()=>({getSessionFromRequest:m.session}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:()=>({rpc:m.rpc})}));
const request=()=>GET(new NextRequest('https://workspace.example/api/workspace/contact-placement'));
it('requires an authenticated owner and honors database denials',async()=>{
    expect((await request()).status).toBe(401);
    m.session.mockResolvedValueOnce({user:{id:'staff',role:'member'}});
    expect((await request()).status).toBe(403);
    expect(m.rpc).not.toHaveBeenCalled();
    m.session.mockResolvedValueOnce({user:{id:'head',role:'owner'}});
    m.rpc.mockResolvedValueOnce({error:{code:'42501'}});
    expect((await request()).status).toBe(403);
});
it('limits the response to reconciled aggregate counts',async()=>{
    m.session.mockResolvedValue({user:{id:'head',role:'owner'}});
    const counts={total:15,pinned:2,local:0,second:8,third:7};
    m.rpc.mockResolvedValueOnce({data:{...counts,extra:'excluded'}});
    expect(await (await request()).json()).toEqual(counts);
    expect(m.rpc).toHaveBeenCalledWith('veo_contact_placement_counts',{p_actor:'head'});
    m.rpc.mockResolvedValueOnce({data:{...counts,total:16}});
    expect((await request()).status).toBe(503);
});
