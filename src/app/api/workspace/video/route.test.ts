import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { POST } from './route';
import { getSupabaseAdmin } from '@/lib/supabase';

const actor=randomUUID(),page=randomUUID(),tenant=randomUUID(),id=randomUUID(),contact=randomUUID();
const session=vi.hoisted(()=>({role:'member'}));
vi.mock('@/lib/get-session',()=>({getSessionFromRequest:async()=>({user:{id:actor}})}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:vi.fn()}));
vi.mock('@/lib/veo-workspace',async importOriginal=>({
    ...await importOriginal<typeof import('@/lib/veo-workspace')>(),
    workspaceScope:async()=>({user_id:actor,page_ids:[page],tenant_id:tenant,role:session.role,reviewed_deals_enabled:true,launch_at:'2026-01-01'})
}));
const rpc=vi.fn(),upsert=vi.fn(),project={id,staff_id:actor,phase:'staff',contact_id:contact,revision:2};
const update=vi.fn(()=>chain);
const chain={select:()=>chain,eq:()=>chain,maybeSingle:()=>({data:project}),upsert,update};
const claim={eq:()=>claim,maybeSingle:vi.fn(()=>({data:{user_id:actor}}))};
const request=(body:object,origin='https://veo.test')=>POST(new NextRequest('https://veo.test/api/workspace/video',{
    method:'POST',headers:{origin,'Content-Type':'application/json'},body:JSON.stringify({page_id:page,id,revision:2,...body})
}));
beforeEach(()=>{
    session.role='member';project.staff_id=actor;project.phase='staff';
    vi.stubEnv('VEO_PRODUCTION_PAGE_IDS',page);
    vi.mocked(getSupabaseAdmin).mockReturnValue({from:(table:string)=>table==='veo_client_claims'?{select:()=>claim}:chain,rpc} as never);
    rpc.mockResolvedValue({error:null});upsert.mockResolvedValue({error:null});
});
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});

it('requires owner and scoped Page for payment settings without a Drive account',async()=>{
    const settings={action:'settings',payment:'Pay here',enabled:true};
    expect((await request(settings)).status).toBe(403);
    session.role='owner';
    expect((await request({...settings,page_id:randomUUID()})).status).toBe(403);
    expect((await request(settings,'https://bad.test')).status).toBe(403);
    expect((await request(settings)).status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({saved_by:actor,tenant_id:tenant}),expect.anything());
});
it('uses only the assigned seller and customer for a new service order',async()=>{
    const order={action:'order',amount:'1250.50',currency:'PHP',seller_id:randomUUID(),contact_id:randomUUID()};
    project.staff_id=randomUUID();
    expect((await request(order)).status).toBe(403);
    project.staff_id=actor;
    expect((await request(order)).status).toBe(200);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('veo_video_order',expect.objectContaining({p_actor:actor,p_id:id,p_revision:2,
        p_data:expect.objectContaining({seller_id:actor,contact_id:contact,unit_minor:125050,request_id:id})}));
});

it('requires the current assignee and uses only the saved Studio link for the staff handoff',async()=>{
    Object.assign(project,{phase:'uploads',staff_id:randomUUID(),order_id:randomUUID(),
        state:{studio:true,resourceUrl:'https://drive.google.com/drive/folders/resource123'}});
    const body={action:'ready',notes:'Use the logo',resourceUrl:'forged',readyBy:'fake'};
    expect((await request(body)).status).toBe(403);
    project.staff_id=actor;
    expect((await request(body)).status).toBe(200);
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({phase:'submit',
        state:expect.objectContaining({resourceUrl:'https://drive.google.com/drive/folders/resource123',readyBy:actor,notes:body.notes,version:1})}));
});

it('blocks a former assignee and prevents duplicate local jobs when polling is interrupted',async()=>{
    Object.assign(project,{phase:'rendering',state:{studio:true,resourceUrl:'https://drive.google.com/drive/folders/resource123'},issue:'Connection interrupted'});
    claim.maybeSingle.mockReturnValueOnce({data:{user_id:randomUUID()}});
    expect((await request({action:'stop'})).status).toBe(409);
    expect((await request({action:'retry'})).status).toBe(409);
    expect(update).not.toHaveBeenCalled();
    project.phase='failed';
    expect((await request({action:'retry',notes:'Use the new supplied details'})).status).toBe(200);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({phase:'submit',
        state:expect.objectContaining({notes:'Use the new supplied details'})}));
});
