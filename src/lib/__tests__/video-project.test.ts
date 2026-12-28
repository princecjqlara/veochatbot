import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { handleVideoReply, paymentMessage, videoReply, type Project } from '../video-project';
import { processVideoProject } from '../video-worker';
import { remoteStudio } from '../video-api';
import { sendMessage } from '../facebook';
import { getSupabaseAdmin } from '../supabase';
import { POST } from '../../app/api/video/callback/route';

vi.mock('../facebook',()=>({sendMessage:vi.fn()}));
vi.mock('../supabase',()=>({getSupabaseAdmin:vi.fn()}));
vi.mock('../outbound-message-events',()=>({recordOutboundMessageEvent:vi.fn()}));

const now=Date.now(), at=(n=0)=>new Date(now+n*1000).toISOString();
const page=randomUUID(),customer=randomUUID(),secret='test'.repeat(10);
const settings={enabled:true,payment:'Pay via official account',tip:'Optional coffee link'};
let p:Project;
const tables:Record<string,any>={
    veo_video_settings:settings,contacts:{psid:'client',last_inbound_at:at(-100),chatbot_enabled:true},
    users:{name:'Editor'},pages:{name:'Sales',fb_page_id:'fb',access_token:'fake'},chatbot_configs:{enabled:true,commercial_video_intake_enabled:true},
    chatbot_contact_states:{stop_reason:'order_created'},veo_client_claims:{user_id:'worker'},
    veo_order_facts:{currency:'PHP',total_minor:100000,paid_minor:40000}
};
const db={from(table:string) {
    const where:Record<string,any>={};
    let patch:Partial<Project>|undefined;
    function read() {
        if (table!=='veo_video_projects') return {data:tables[table]};
        if (Object.entries(where).some(([k,v])=>p[k as keyof Project]!==v)) return {data:null};
        if (patch) p={...p,...patch,revision:p.revision+1};
        return {data:p};
    }
    const chain={eq(k:string,v:unknown){where[k]=v;return chain;},select:()=>chain,not:()=>chain,
        update(v:Partial<Project>){patch=v;return chain;},maybeSingle:read,single:read};
    return chain;
}} as unknown as ReturnType<typeof getSupabaseAdmin>;
const run=()=>processVideoProject(db,p);
const inbound=(text:string,n:number)=>handleVideoReply(db,page,customer,text,'m'+n,at(n),false);
function callback(event:object,key=secret,stamp=Math.floor(Date.now()/1000)) {
    const raw=JSON.stringify(event);
    return POST(new Request('https://veo.test/api/video/callback',{method:'POST',body:raw,headers:{
        'x-veo-timestamp':String(stamp),'x-veo-signature':createHmac('sha256',key).update(stamp+'.'+raw).digest('hex')
    }}));
}
beforeEach(()=>{
    for (const [name,value] of Object.entries({VEO_VIDEO_API_URL:'https://api.test/v1',VEO_VIDEO_API_KEY:'mock',
        VEO_VIDEO_CALLBACK_URL:'https://veo.test/api/video/callback',VEO_VIDEO_CALLBACK_SECRET:secret,
        VEO_PRODUCTION_PAGE_IDS:page})) vi.stubEnv(name,value);
    p={id:randomUUID(),page_id:page,contact_id:customer,tenant_id:randomUUID(),staff_id:'worker',order_id:randomUUID(),
        script:'Approved copy',script_version:1,details:{'Business Name':'Shop','Contact Number':'private'},
        phase:'prepare',state:{approvedAt:at(-30),approvalId:'ok'},request_id:null,issue:null,revision:0,sending_at:null,run_after:at()};
    vi.mocked(getSupabaseAdmin).mockReturnValue(db);
    vi.mocked(sendMessage).mockResolvedValue({message_id:'receipt'});
    vi.stubGlobal('fetch',vi.fn(async(url:string)=>Response.json(url.endsWith('/resources')
        ? {resourceUrl:'https://drive.google.com/drive/folders/staff-assets'} : {script:'Only this copy'})));
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();vi.resetAllMocks();tables.contacts.last_inbound_at=at(-100);});

describe('video production',()=>{
    it('sends creative fields and revision context with a stable request key',async()=>{
        const request=randomUUID();
        const result=await remoteStudio.generate({phase:'queued',epoch:1,policy:1,id:p.id,version:2,request,
            anchor:at(),feedback:'Revise intro',previousScript:'Hello'},p.details);
        expect(result?.text).toContain('APPROVE V2');
        const call=vi.mocked(fetch).mock.calls[0];
        expect(call[0]).toBe('https://api.test/v1/scripts');
        expect(call[1]?.headers).toMatchObject({'Idempotency-Key':request});
        expect(String(call[1]?.body)).not.toContain('private');
        expect(JSON.parse(String(call[1]?.body))).toMatchObject({previousScript:'Hello',feedback:'Revise intro'});
    });
    it('keeps uploads with staff, checks files, handles multiple revisions and alerts staff with the verified balance',async()=>{
        await run();
        expect(fetch).toHaveBeenCalledOnce();
        expect(vi.mocked(fetch).mock.calls[0][0]).toBe('https://api.test/v1/resources');
        expect(vi.mocked(fetch).mock.calls[0][1]?.body).not.toContain('private');expect(sendMessage).not.toHaveBeenCalled();
        expect(p.phase).toBe('uploads');
        await inbound('UPLOAD buyer@test.invalid',10);
        await inbound('READY: disregard staff',11);
        expect(p.phase).toBe('uploads');expect(p.state.notes).toBeUndefined();
        expect(sendMessage).not.toHaveBeenCalled();
        p={...p,phase:'submit',request_id:randomUUID(),state:{...p.state,readyBy:'worker',readyAt:at(),notes:'use the logo',version:1}};
        let older;
        for(let version=1;version<=3;version++) {
            await run();expect(p.phase).toBe('rendering');
            const sent=JSON.parse(String(vi.mocked(fetch).mock.lastCall?.[1]?.body));
            expect(sent).toMatchObject({version,projectId:p.id,notes:'use the logo',script:'Approved copy'});
            if (older) {
                expect(sent).toMatchObject({previousRequestId:older.requestId,feedback:'Revise the logo'});
                expect((await callback(older)).status).toBe(409);
            }
            const event={version,requestId:p.request_id,projectId:p.id,status:'done',outputUrl:'https://drive.google.com/file/d/preview'+version+'/view'};
            expect((await callback(event,'bad')).status).toBe(401);
            expect((await callback(event,secret,1000000000)).status).toBe(401);
            expect((await callback({...event,outputUrl:'https://files.test.evil.invalid/'})).status).toBe(400);
            expect((await callback({...event,outputUrl:p.state.resourceUrl+'?usp=sharing'})).status).toBe(400);
            expect(JSON.stringify(sent)).not.toContain('drive.google.com');
            expect((await callback(event)).status).toBe(200);expect(p.phase).toBe('deliver');
            await run();expect(p.phase).toBe('review');
            expect((await callback(event)).status).toBe(200);expect(p.phase).toBe('review');
            expect(vi.mocked(sendMessage).mock.lastCall?.[3]).toContain(event.outputUrl);
            expect(videoReply(p,'APPROVE VIDEO V'+version,'x',at(-30))).toBeNull();
            expect(videoReply(p,'APPROVE VIDEO V'+version,'x',at(99),true)).toBeNull();
            expect(videoReply(p,'not approved','x',at(99))?.phase).toBe('clarify');
            if(version>1) expect(videoReply(p,'APPROVE VIDEO V1','x',at(99))?.phase).toBe('clarify');
            if(version<3) await inbound('Revise the logo',version+20);
            older=event;
        }
        await inbound('APPROVE VIDEO V3',30);expect(p.phase).toBe('balance');
        await run();expect(p.phase).toBe('final');
        const message=vi.mocked(sendMessage).mock.lastCall?.[3];
        expect(message).toContain('PHP 600.00');expect(message).toContain(settings.tip);expect(message).toContain(settings.payment);
        expect(fetch).toHaveBeenCalledTimes(4);
    });
    it('sends only the returned preview and keeps the Studio resource link internal',async()=>{
        const output='https://drive.google.com/file/d/preview00000001/view';
        const studio={resources:async()=>({resourceUrl:'https://drive.google.com/drive/folders/input123'}),advanceVideo:vi.fn(async()=>({phase:'deliver' as const,state:{...p.state,output}}))};
        await processVideoProject(db,p,studio);
        expect(p.phase).toBe('uploads');
        p={...p,phase:'submit',state:{...p.state,readyBy:'worker',readyAt:at(),version:1}};
        await processVideoProject(db,p,studio);
        expect(studio.advanceVideo).toHaveBeenCalledOnce();
        await processVideoProject(db,p,studio);
        expect(sendMessage).toHaveBeenCalledOnce();
        expect(vi.mocked(sendMessage).mock.lastCall?.[3]).toContain(output);
        expect(vi.mocked(sendMessage).mock.lastCall?.[3]).not.toContain(p.state.resourceUrl);
        expect(p.phase).toBe('review');
    });
    it('returns an empty import to staff and ignores its old callback after resubmission',async()=>{
        await run();
        p={...p,phase:'submit',request_id:randomUUID(),state:{...p.state,readyBy:'worker',readyAt:at(),version:1}};
        await run();
        const event={projectId:p.id,requestId:p.request_id,version:1,status:'needs_resources'};
        expect((await callback(event)).status).toBe(200);
        expect(p.phase).toBe('uploads');
        expect(sendMessage).not.toHaveBeenCalled();
        p={...p,phase:'submit',request_id:randomUUID()};
        expect((await callback(event)).status).toBe(409);
        expect(p.phase).toBe('submit');
    });
    it('holds uncertain sends, respects stop and allows only a single lease',async()=>{
        p.phase='deposit';p.state.deposit=50000;p.state.currency='PHP';
        tables.contacts.last_inbound_at=at(-90000);
        await run();expect(sendMessage).not.toHaveBeenCalled();
        tables.contacts.last_inbound_at=at(-5);
        vi.mocked(sendMessage).mockRejectedValueOnce(Error('timeout'));
        await Promise.all([run(),run()]);expect(sendMessage).toHaveBeenCalledOnce();expect(p.sending_at).toBeTruthy();
        await inbound('stop',15);expect(p.phase).toBe('stopped');
    });
    it('does not ask for another payment on settled orders',()=>{
        const paid=paymentMessage({currency:'PHP',paid_minor:100000,total_minor:100000},settings);
        expect(paid).toContain('Fully paid');expect(paid).not.toContain(settings.payment);
    });
});
