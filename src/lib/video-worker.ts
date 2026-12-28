import {advanceHosted,videoAuthority,releaseAuthorized} from './hosted-production';
import {folderUrl,videoDrive} from './video-drive';
import {videoStage} from './video-project';
import { sendMessage } from './facebook';
import { recordOutboundMessageEvent } from './outbound-message-events';
import { isChatbotContactAllowed } from './chatbot-control';
import { canAutomateReply } from './human-agent-window';
import { getAutomationPageScope } from './page-automation-scope';
import { getSupabaseAdmin } from './supabase';
import { formatAmount, paymentMessage, productionPages, updateProject, type VideoSettings, type Project, type VideoDb, type Phase } from './video-project';
import { resourceLink, outputLink } from './video-links';
import type { studioClient } from './studio-client';
type StudioVideo = Pick<ReturnType<typeof studioClient>,'advanceVideo'|'resources'>;
import { submitVideo, requestResources } from './video-api';

const later = (seconds: number) => new Date(Date.now()+seconds*1000).toISOString();
const prompt = (version: number) => 'Okay na ba ang video? I-reply ang APPROVE VIDEO V' + version +
    ' kung final na, o REVISE at ang listahan ng changes kung may ipapabago pa.';
const delivery = async (db: VideoDb,p: Project,settings: VideoSettings): Promise<{text:string;next:Phase}> => {
    const s = p.state;
    switch (p.phase) {
        case 'copy_send':return {text:'Script V'+p.script_version+'\n\n'+p.script+'\n\nI-reply ang APPROVE V'+p.script_version+' o REVISE kasama ang changes.',next:'copy_review'};
        case 'deliver_all':return {text:'Salamat sa pag-approve! Narito ang complete output folder ng inyong project.\n'+s.finalUrl,next:'closed'};
        case 'deposit': return {text:'Para sa down payment na ' + formatAmount(s.currency!,s.deposit!) +
            ', ito ang payment details po.\n' + settings.payment + '\nPakisend ang proof para ma-verify ng staff.', next:'staff'};
        case 'deliver': {
            const link = outputLink(s.output, s.hosted&&s.inputId?folderUrl(s.inputId):s.resourceUrl);
            if (!link) throw Error('Invalid video link');
            return {text:'Video V' + s.version + ' • ' + link + '\n\n' + prompt(s.version!),next:'review'};
        }
        case 'clarify': return {text:prompt(s.version!),next:'review'};
        case 'balance': {
            const facts = await db.from('veo_order_facts').select('total_minor,paid_minor,currency,done_at,settlement_tolerance_minor')
                .eq('id',p.order_id).eq('page_id',p.page_id).eq('tenant_id',p.tenant_id).eq('seller_id',p.staff_id)
                .eq('contact_id',p.contact_id).single();
            if (facts.error || !facts.data) throw Error('Order unavailable');
            return {text:paymentMessage(facts.data,settings),next:'final'};
        }
        default: throw Error('Unexpected delivery');
    }
};

export async function processVideoProject(db: VideoDb, row: Project, studio?:StudioVideo) {
    // Compare-and-swap leases expire for idempotent work only.
    const p = await updateProject(db,row,{run_after:later(240),issue:row.issue});
    if (!p) return;
    const save = (patch:Partial<Project>) => updateProject(db,p,patch);
    const wait = (issue:string,seconds=60) => save({issue,run_after:later(seconds)});
    try {
        const [settings,contact,config,bot] = await Promise.all([
            db.from('veo_video_settings').select('*').eq('page_id',p.page_id).eq('tenant_id',p.tenant_id).single(),
            db.from('contacts').select('psid,name,chatbot_enabled,pipeline_stage,last_inbound_at').eq('id',p.contact_id).eq('page_id',p.page_id).single(),
            db.from('chatbot_configs').select('enabled,commercial_video_intake_enabled,trial_mode_enabled,trial_contact_id').eq('page_id',p.page_id).single(),
            db.from('chatbot_contact_states').select('stop_reason').eq('page_id',p.page_id).eq('contact_id',p.contact_id).single()
        ]);
        if (!settings.data || !contact.data || !config.data || !bot.data) throw Error('Missing context');
        const c = contact.data, s=p.state;
        if (!settings.data.enabled || !config.data.enabled || !config.data.commercial_video_intake_enabled ||
            !isChatbotContactAllowed(config.data,p.contact_id) || c.chatbot_enabled === false ||
            ['not_qualified','opted_out'].includes(c.pipeline_stage) || ['opt_out','manual','refusal','not_qualified'].includes(bot.data.stop_reason)) {
            return wait('Paused by Page or contact controls.',300);
        }
        if (!!s.hosted!==(process.env.VEO_VIDEO_PROVIDER==='hosted_studio'))return wait('Restore the original provider.',300);
        if (p.phase==='assign'&&s.hosted){
            if(!videoStage('assignment'))return wait('Assignment paused.',300);
            const result=await db.rpc('veo_hosted_offer',{p_id:p.id});
            if(result.error)throw Error('Offer unavailable');
            return;
        }
        if (p.phase==='assign') {
            const result = await db.rpc('veo_video_assign',{p_id:p.id});
            if (result.error) throw Error('Assignment unavailable');
            return;
        }
        const claim = await db.from('veo_client_claims').select('user_id,released_at').eq('contact_id',p.contact_id)
            .eq('tenant_id',p.tenant_id).eq('page_id',p.page_id).maybeSingle();
        if (claim.error || claim.data?.released_at || !p.staff_id || claim.data?.user_id!==p.staff_id){
            if(!claim.error&&s.hosted&&s.grantId)await (await videoDrive(p)).revokeInput();
            return wait('Check the current client assignment.');
        }
        if(s.hosted&&await advanceHosted(db,p)!=='send')return;
        if(!s.hosted)switch (p.phase) {
            case 'prepare': {
                const [page,staff]=await Promise.all([
                    db.from('pages').select('name').eq('id',p.page_id).eq('veo_tenant_id',p.tenant_id).eq('veo_enabled',true).single(),
                    db.from('users').select('name').eq('id',p.staff_id).eq('is_active',true).single()
                ]);
                if (!page.data || !staff.data) return wait('Check the Page and assigned staff account.');
                const names={pageName:page.data.name,contactName:c.name || p.details['Business Name'],staffName:staff.data.name};
                const resource=await (studio ? studio.resources(p,names) : requestResources(p,names));
                if (!resource) return save({run_after:later(15)});
                const resourceUrl=resourceLink(resource.resourceUrl);
                if (!resourceUrl) return save({phase:'failed',issue:'Studio could not provide a valid staff resource link. Check Studio settings before retrying.'});
                return save({phase:'uploads',state:{...s,resourceUrl,studio:!!studio}});
            }
            case 'rendering':
            case 'submit': {
                if (!s.readyBy || !s.readyAt || !resourceLink(s.resourceUrl) || !!studio!==s.studio) {
                    return wait('Check the staff handoff and configured Studio provider.');
                }
                if (studio) return save(await studio.advanceVideo(p));
                if (p.phase==='rendering') return wait('Still waiting for the provider callback. Check the render before retrying.',3600);
                const submittedAt = new Date().toISOString();
                await submitVideo(p);
                return save({phase:'rendering',state:{...s,submittedAt},run_after:later(3600)});
            }
            case 'uploads': return;
            case 'deliver': break;
        }
        const page = await db.from('pages').select('fb_page_id,access_token').eq('id',p.page_id)
            .eq('veo_tenant_id',p.tenant_id).eq('veo_enabled',true).single();
        if (page.error || !page.data?.access_token || !c.psid) throw Error('Page unavailable');
        const message = await delivery(db,p,settings.data);
        if (!canAutomateReply(c.last_inbound_at)) return wait('Waiting for the customer to reopen the Messenger reply window.');
        // A timeout can occur after Messenger accepts the bubble. Staff must
        // inspect the conversation before explicitly releasing a held send.
        const sending = await save({sending_at:new Date().toISOString()});
        if (!sending) return;
        if(s.hosted){
            const authority=await videoAuthority(db,sending);
            if(!authority?.access||(s.reviewId&&p.phase!=='copy_send'&&authority.order!==p.order_id)||
               (p.phase==='deliver_all'&&!releaseAuthorized(p,!!authority.paid))){
                await updateProject(db,sending,{sending_at:null,issue:'Delivery authorization changed.',run_after:later(120)});return;
            }
        }
        const sent = await sendMessage(page.data.fb_page_id,page.data.access_token,c.psid,message.text,'RESPONSE');
        if (!sent.message_id) throw Error('No receipt');
        await updateProject(db,sending,{phase:message.next,sending_at:null,state:{...s,
            ...(p.phase==='deposit'?{depositSent:true}:{}),receipt:sent.message_id,deliveredAt:new Date().toISOString()}});
        await recordOutboundMessageEvent(db,{pageId:p.page_id,contactId:p.contact_id,messageId:sent.message_id,
            sourceType:'chatbot',sourceName:'Video order • ' + p.phase,messageKind:'RESPONSE'});
    } catch {
        await wait('Check ' + p.phase.replaceAll('_',' ') + ' settings and service access. Automatic retry pending.',180);
    }
}

export async function runVideoQueue(studio?:StudioVideo) {
    const db=getSupabaseAdmin();
    const scope=await getAutomationPageScope(db);
    const pages=productionPages().filter(id=>!scope || scope.includes(id));
    if (!pages.length) return;
    if(process.env.VEO_VIDEO_PROVIDER==='hosted_studio'&&videoStage('uploads')){
        const grants=await db.from('veo_video_stale_inputs').select('*').in('page_id',pages).order('updated_at').limit(10);
        if(grants.error)console.error('Cannot check stale video input grants.');
        for(const p of (grants.data||[]) as Project[]){
            try{
                await (await videoDrive(p)).revokeInput();
                await updateProject(db,p,{state:{...p.state,resourceUrl:undefined,grantId:undefined},
                    issue:'Input access removed. Review the assignment before proceeding.'});
            }catch{console.error('Review stale video input access for project',p.id);}
        }
    }
    if(process.env.VEO_VIDEO_PROVIDER==='hosted_studio'&&videoStage('reminders')){
        await db.rpc('veo_video_reminders',{p_pages:pages});
    }
    const rows=await db.from('veo_video_projects').select('*').in('page_id',pages)
        .not('phase','in','(staff,uploads,playback,review,copy_review,failed,final,closed,stopped)').is('sending_at',null)
        .lte('run_after',new Date().toISOString()).order('run_after').limit(10);
    if (rows.error) throw Error('Video queue unavailable');
    for (const row of rows.data || []) await processVideoProject(db,row as Project,studio);
}
