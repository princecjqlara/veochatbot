import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { getSupabaseAdmin } from '@/lib/supabase';
import { workspaceScope, philippineDate, uuid } from '@/lib/veo-workspace';
import { parseMoneyMinor } from '@/lib/money-minor';
import { serviceRequest } from '@/lib/veo-service-orders';
import { resourceLink } from '@/lib/video-links';
import {staffChange} from '@/lib/video-staff';
import { videoStage, productionPages, updateProject, type Project } from '@/lib/video-project';

export const dynamic='force-dynamic';
const json = (value:unknown,status=200) => NextResponse.json(value,{status,headers:{'Cache-Control':'no-store'}});
const fail = (error:string,status=400) => json({error},status);
const stale = () => fail('The project changed. Refresh before trying again.',409);
async function context(req:NextRequest) {
    const session=await getSessionFromRequest(req);
    const scope=session?.user?.id && await workspaceScope(session.user.id,req);
    if (!scope || !scope.launch_at) return null;
    const pages=productionPages().filter(id=>uuid(id) && scope.page_ids.includes(id));
    return {db:getSupabaseAdmin(),scope,pages,owner:scope.role==='owner'};
}
export async function GET(req:NextRequest) {
    if (!productionPages().length && req.nextUrl.searchParams.get('count')==='1') return json({count:0});
    try {
        const ctx=await context(req);
        if (!ctx) return fail('Workspace access required',403);
        const {db,scope,pages,owner}=ctx;
        const countOnly=req.nextUrl.searchParams.get('count')==='1';
        if (!pages.length) return json({projects:[],pages:[],count:0,owner});
        let list=db.from(owner?'veo_video_projects':'veo_video_assigned_projects').select(countOnly?'id':'*',{count:'exact',head:countOnly})
            .eq('tenant_id',scope.tenant_id).in('page_id',pages).not('phase','in','(closed,stopped)');
        const contactId=req.nextUrl.searchParams.get('contact_id');
        if(contactId){
            if(!uuid(contactId))return fail('Choose a client.');
            list=list.eq('contact_id',contactId);
        }
        if (!owner) list=list.eq('staff_id',scope.user_id);
        if (countOnly) {
            const r=await list.or('phase.in.(staff,uploads,failed,balance,final,playback),sending_at.not.is,issue.not.is.null');
            return r.error?fail('Count unavailable',503):json({count:r.count});
        }
        const offset=Math.max(0,Number(req.nextUrl.searchParams.get('offset'))||0);
        const [projects,labels,settings]=await Promise.all([
            list.order('created_at').order('id').range(offset,offset+49),
            db.from('pages').select('id,name').eq('veo_tenant_id',scope.tenant_id).in('id',pages).eq('veo_enabled',true),
            owner?db.from('veo_video_settings').select('page_id,enabled,payment,tip').eq('tenant_id',scope.tenant_id).in('page_id',pages):null
        ]);
        if (projects.error || labels.error || settings?.error) throw Error();
        const rows=projects.data as unknown as Project[];
        const staff=Array.from(new Set(rows.flatMap(p=>p.staff_id?[p.staff_id]:[])));
        const [users,contacts,orders]=await Promise.all([
            staff.length?db.from('users').select('id,name').in('id',staff):null,
            rows.length?db.from('contacts').select('id,name').in('page_id',pages).in('id',rows.map(p=>p.contact_id)):null,
            staff.length?db.from('veo_order_facts').select('contact_id,seller_id,page_id,id,description,total_minor,currency,paid_minor')
                .eq('tenant_id',scope.tenant_id).in('seller_id',staff).in('contact_id',rows.map(p=>p.contact_id)).in('page_id',pages).order('created_at',{ascending:false}):null
        ]);
        if (users?.error || contacts?.error || orders?.error) throw Error();
        const hosted=rows.filter(p=>p.state.hosted).map(p=>p.id);
        const events=hosted.length?await db.from('veo_video_events').select('project_id,phase,version,created_at,reminder,message_id').in('project_id',hosted).order('created_at',{ascending:false}).limit(500):null;
        return json({owner,serviceOrders:scope.reviewed_deals_enabled===true,count:projects.count,pages:labels.data.map(page=>({...page,settings:settings?.data?.find(s=>s.page_id===page.id)})),
            projects:rows.map(p=>({...p,state:p.state.hosted?{...p.state,binding:undefined,grantId:undefined,stagingId:undefined,
                masterFolder:undefined,master:undefined,finalUrl:undefined,outputId:undefined,manifest:undefined,
                frozen:p.state.frozen?true:undefined}:p.state,
                events:events?.data?.filter(e=>e.project_id===p.id),staff:users?.data?.find(u=>u.id===p.staff_id)?.name,
                customer:contacts?.data?.find(c=>c.id===p.contact_id)?.name,
                orders:orders?.data?.filter(o=>o.contact_id===p.contact_id && o.page_id===p.page_id && o.seller_id===p.staff_id && (!p.order_id || o.id===p.order_id)) || []}))});
    } catch {return fail('Video queue is unavailable. Check the production migration.',503);}
}

export async function POST(req:NextRequest) {
    if (req.headers.get('origin')!==req.nextUrl.origin) return fail('Same-origin request required',403);
    try {
        const ctx=await context(req);
        if (!ctx) return fail('Workspace access required',403);
        const {scope,pages,owner,db}=ctx;
        const body=await req.json();
        if (!pages.includes(body.page_id)) return fail('Page access required',403);
        if (body.action==='settings') {
            if (!owner) return fail('Owner access required',403);
            const payment=String(body.payment||'').trim(),tip=String(body.tip||'').trim();
            if (!payment || payment.length>600 || tip.length>300) return fail('Check payment and tip instructions.');
            const saved=await db.from('veo_video_settings').upsert({page_id:body.page_id,tenant_id:scope.tenant_id,
                saved_by:scope.user_id,payment,tip,enabled:body.enabled===true},{onConflict:'page_id'});
            return saved.error?fail('Settings could not be saved.',503):json({saved:true});
        }
        if(body.action==='manual_script'&&process.env.VEO_VIDEO_PROVIDER==='hosted_studio'&&videoStage('scripts')){
            const script=String(body.script||'').trim();
            if(!uuid(body.contact_id)||!script||script.length>1600||/[<>]/.test(script)||!scope.reviewed_deals_enabled)return fail('Check the client and script.');
            const [claim,settings,config,state]=await Promise.all([
                db.from('veo_client_claims').select('claimed_at').eq('tenant_id',scope.tenant_id).eq('page_id',body.page_id).eq('contact_id',body.contact_id).eq('user_id',scope.user_id).is('released_at',null).single(),
                db.from('veo_video_settings').select('enabled').eq('page_id',body.page_id).eq('tenant_id',scope.tenant_id).single(),
                db.from('chatbot_configs').select('enabled,commercial_video_intake_enabled,trial_mode_enabled,trial_contact_id').eq('page_id',body.page_id).single(),
                db.from('chatbot_contact_states').select('status,studio_review,collected_details').eq('page_id',body.page_id).eq('contact_id',body.contact_id).single()
            ]);
            const c=config.data;
            if(!claim.data||!settings.data?.enabled||!c?.enabled||!c.commercial_video_intake_enabled||
                (c.trial_mode_enabled&&c.trial_contact_id!==body.contact_id)||!state.data||
                (state.data.status==='active'&&state.data.studio_review))return fail('Check assignment, active script and Page controls.',409);
            const saved=await db.from('veo_video_projects').insert({id:randomUUID(),request_id:randomUUID(),phase:'copy_send',tenant_id:scope.tenant_id,
                contact_id:body.contact_id,page_id:body.page_id,staff_id:scope.user_id,script,script_version:1,details:state.data.collected_details||{},
                state:{hosted:true,claimAt:claim.data.claimed_at,staffText:true,approvalId:'',approvedAt:new Date().toISOString()}});
            return saved.error?stale():json({saved:true});
        }
        if (!uuid(body.id) || !Number.isSafeInteger(body.revision)) return stale();
        const row=await db.from('veo_video_projects').select('*').eq('id',body.id)
            .eq('tenant_id',scope.tenant_id).eq('page_id',body.page_id).eq('revision',body.revision).maybeSingle();
        if (row.error || !row.data) return stale();
        const p=row.data as Project;
        if (!owner && p.staff_id!==scope.user_id) return fail('Assigned staff access required',403);
        if (['closed','stopped'].includes(p.phase)) return stale();
        const save=async (patch:Partial<Project>) => await updateProject(db,p,patch)?json({saved:true}):stale();
        if (!owner || body.action==='ready') {
            const claim=await db.from('veo_client_claims').select('user_id,released_at,claimed_at').eq('contact_id',p.contact_id)
                .eq('page_id',p.page_id).eq('tenant_id',scope.tenant_id).maybeSingle();
            if (claim.error || !claim.data || claim.data.released_at || claim.data.user_id!==p.staff_id) return fail('Check the current staff assignment.',409);
            if(p.state?.hosted&&Date.parse(claim.data.claimed_at)!==Date.parse(p.state.claimAt||''))return stale();
        }
        if (body.action==='stop') return await save({phase:'stopped',sending_at:null});
        if (p.sending_at) {
            if (owner && body.action==='release' && Date.now()-Date.parse(p.sending_at)>120000) return await save({sending_at:null});
            return stale();
        }
        if(p.state?.hosted){
            if(process.env.VEO_VIDEO_PROVIDER!=='hosted_studio')return fail('Restore hosted Studio first.',409);
            if(['prepare','inspect','reinspect'].includes(body.action)&&!videoStage('uploads'))return fail('Uploads are paused.',409);
            if(body.action==='authorize'&&!videoStage('release'))return fail('Release is paused.',409);
            if(body.action==='edit_script'&&!videoStage('scripts'))return fail('Script changes are paused.',409);
            const patch=staffChange(p,scope.user_id,body);
            if(!patch)return stale();
            return await save(patch);
        }
        if (body.action==='ready' && p.phase==='uploads' && p.staff_id && p.order_id) {
            if (!resourceLink(p.state.resourceUrl)) return stale();
            const notes=String(body.notes||'').trim();
            if (notes.length>1500) return fail('Use up to 1,500 characters for production notes.');
            return await save({phase:'submit',request_id:randomUUID(),state:{...p.state,notes,version:1,
                readyBy:scope.user_id,readyAt:new Date().toISOString()}});
        }
        if (p.phase==='staff' && p.staff_id) {
            if (body.action==='link' || body.action==='order') {
                if (body.action==='order' && !scope.reviewed_deals_enabled) return fail('Service orders require reviewed deals. Link an existing order or ask the Owner to enable reviewed deals.',409);
                if (body.action==='link' && !uuid(body.order_id)) return fail('Choose an order.');
                const data=body.action==='link'?{order_id:body.order_id}:serviceRequest({
                    request_id:p.id,seller_id:p.staff_id,contact_id:p.contact_id,billing:'once',service_name:'Commercial video • script V'+p.script_version,
                    rate:body.amount,currency:body.currency,starts_on:philippineDate()
                },uuid);
                const result=await db.rpc('veo_video_order',{p_actor:scope.user_id,p_id:p.id,p_revision:p.revision,p_data:data});
                return result.error?fail('Check the seller, client and order in Receipts before retrying.',409):json({saved:true});
            }
            if (body.action==='deposit' && !p.state.depositSent && /^[A-Z]{3}$/.test(body.currency)) {
                return await save({phase:'deposit',state:{...p.state,deposit:parseMoneyMinor(body.amount),currency:body.currency}});
            }
        }
        if (body.action==='retry' && (p.phase==='failed' || (p.phase==='rendering' && !p.state.studio && p.issue && p.state.submittedAt && Date.now()-Date.parse(p.state.submittedAt)>=3600000))) {
            const notes=String(body.notes??p.state.notes??'').trim();
            if (notes.length>1500) return fail('Use up to 1,500 characters for production notes.');
            return await save({phase:p.state.resourceUrl?'submit':'prepare',request_id:randomUUID(),state:{...p.state,notes,submittedAt:undefined}});
        }
        if (body.action==='close' && p.phase==='final') return await save({phase:'closed'});
        return stale();
    } catch { return fail('Could not save. Check your details and refresh before retrying.'); }
}
