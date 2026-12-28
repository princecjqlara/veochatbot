import { randomUUID } from 'node:crypto';
import { classifyChatbotStopIntent } from './chatbot-control';
import type { getSupabaseAdmin } from './supabase';

export type VideoDb = ReturnType<typeof getSupabaseAdmin>;
export type VideoSettings = { payment: string; tip: string; enabled: boolean };
export type HostedPhase='playback'|'copy_send'|'copy_review'|'copy_revise'|'inspect'|'publish'|'settlement'|'unlock'|'deliver_all';
export type Phase = HostedPhase | 'assign' | 'staff' | 'deposit' | 'prepare' | 'uploads' | 'submit' | 'rendering' | 'failed' | 'deliver' | 'review' | 'clarify' |
    'balance' | 'final' | 'closed' | 'stopped';
export type Project = {
    id: string; page_id: string; tenant_id: string; contact_id: string; staff_id: string | null; order_id: string | null;
    created_at?:string; updated_at?:string;
    script: string; script_version: number; details: Record<string,string>; phase: Phase; revision: number;
    request_id: string | null; issue: string | null; sending_at: string | null; run_after: string;
    state: {
        hosted?:boolean;binding?:import('./hosted-studio').Binding;claimAt?:string;
        reviewId?:string; snapshot?:string; checkedAt?:string; counts?:Record<string,number>;
        needsPlayback?:boolean;playbackId?:string;qaBy?:string;qaAt?:string;
        frozen?:{url:string;sizes:number[]}; master?:string; sha256?:string; masterFolder?:string;
        inputId?:string; stagingId?:string; outputId?:string;manifest?:string;previewId?:string;grantId?:string;
        decision?:{id:string;actor:string;at:string;videoId:string;approval:string;mode:'only'|'paid'};
        finalUrl?:string;retryPhase?:Phase;held?:boolean;attempt?:number;package?:'video'|'poster';
        viewer?:string;copyChanges?:string;revisions?:number; staffText?:boolean;
        approvedAt: string; approvalId: string; resourceUrl?: string;
        readyBy?: string; readyAt?: string; studio?: boolean;
        imported?: boolean; videoId?: string; priorVideoId?: string;
        lastInbound?: string; lastMid?: string; deliveredAt?: string; receipt?: string; notes?: string;
        version?: number; feedback?: string; output?: string; acceptedAt?: string; acceptanceId?: string;
        deposit?: number; currency?: string; depositSent?: boolean; submittedAt?: string; previousRequest?: string;
    };
};
export type OrderFacts = { total_minor: number; currency: string; paid_minor: number; done_at?: string | null; settlement_tolerance_minor?: number };
export function videoStage(stage:string) {
    return process.env.VEO_VIDEO_STAGES?.split(',').map(x=>x.trim()).includes(stage)===true;
}
export function productionPages() {
    return (process.env.VEO_PRODUCTION_PAGE_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
}
export async function productionEnabled(db: {from:(table:string)=>any},page:string) {
    if (!productionPages().includes(page)) return true; // Local Studio pages have their own opt-in.
    if(process.env.VEO_VIDEO_PROVIDER==='hosted_studio'&&!videoStage('scripts'))return false;
    const result=await db.from('veo_video_settings').select('enabled').eq('page_id',page).maybeSingle();
    if (result.error) throw Error('Cannot verify video settings');
    return result.data?.enabled===true;
}
export function creativeDetails(details: Record<string,string>) {
    if(!details['Product or Service']&&details['Product or service'])
        details={...details,'Product or Service':details['Product or service']};
    return Object.fromEntries(['Business Name','Business Industry','Product or Service','Page / Social Media Link',
        'Business Location','Goal ng video','Preferred Video Length','Preferred Style','Portrait or Landscape?',
        'Additional Instructions','Audience','Offer and terms','Exact CTA','Public contact'].filter(k => details[k]).map(k => [k, details[k]]));
}

export function formatAmount(currency: string, amount: number) {
    if (!/^[A-Z]{3}$/.test(currency) || !Number.isSafeInteger(amount) || amount < 0) throw Error('Check payment amount');
    return currency + ' ' + (amount / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
export function paymentMessage(order: OrderFacts, settings: VideoSettings) {
    const total = Number(order.total_minor), paid = Number(order.paid_minor);
    if (!Number.isSafeInteger(paid) || paid < 0 || total <= 0) throw Error('Review payments');
    const balance = Math.max(0,total-paid);
    const due = order.done_at && balance <= Number(order.settlement_tolerance_minor || 0) ? 0 : balance;
    const price = formatAmount(order.currency,total);
    return ['Salamat sa pag-approve ng video! Ipinasa na namin sa staff ang final check.',
        'Total: ' + price + ' • Verified: ' + formatAmount(order.currency,paid),
        due ? 'Remaining balance: ' + formatAmount(order.currency,due) + '\n' + settings.payment +
        '\nKung nakabayad na, pakisend ang proof para ma-check ng staff. Huwag magbayad ulit.' : 'Fully paid na po. Salamat!',
        'Kung gusto mo kaming ilibre ng kape, optional lang ang tip. ' + (settings.tip || settings.payment)
    ].join('\n\n');
}

export function videoReply(p: Project, message: string, mid: string, at: string, attachment = false): Partial<Project> | null {
    const input = message.trim().replace(/\s+/g,' ');
    const s = p.state, time = Date.parse(at);
    if (!mid || !Number.isFinite(time) || time <= Date.parse(s.approvedAt) || mid === s.lastMid) return null;
    if (classifyChatbotStopIntent(input,{stopOnOptOut:true,stopOnRefusal:true})) return { phase:'stopped',sending_at:null,issue:'Customer stopped automatic messages' };
    if (p.sending_at || attachment || !input || !s.receipt || !(time > Date.parse(s.deliveredAt || '')) ||
        (s.lastInbound && time <= Date.parse(s.lastInbound))) return null;
    const state = { ...s, lastInbound:at,lastMid:mid };
    // Upload readiness comes exclusively from the authenticated workspace.
    if(s.hosted && p.phase==='copy_review'){
        if(input.toLowerCase().replace(/[.!]+$/,'')==='approve v'+p.script_version)
            return {phase:s.reviewId?'submit':s.resourceUrl?'uploads':'staff',state:{...state,approvedAt:at,approvalId:mid,copyChanges:undefined}};
        if(/^revise[\s:,-]+\S/i.test(input)&&input.length<=2000)
            return {phase:'copy_revise',request_id:randomUUID(),state:{...state,copyChanges:input}};
        return null;
    }
    if (p.phase !== 'review' || !s.version || !s.output) return null;
    const approval = /^(?:approve video|video approved|ok(?:ay)? na(?: po)?(?: ang video)?|(?:it's |it is )?okay already|approved)(?: v(\d+))?[.!]*$/i.exec(input);
    if (approval && (!s.hosted||input.toLowerCase().replace(/[.!]+$/,'')==='approve video v'+s.version) &&
        (approval[1] ? approval[1] === String(s.version) : s.version === 1)) {
        return { phase:s.hosted?'final':'balance',state:{...state,acceptedAt:at,acceptanceId:mid} };
    }
    const edits = /^(?:revise|revision|edit|change|palitan|paki(?:palit|bago|dagdag)|tanggalin|remove|add|make it|gawin|paikliin)\b[\s:,-]+\S/i;
    if ((edits.test(input) || /\b(?:pero|but|kaso)\b\s+\S/i.test(input)) &&
        !/^revise\s+po[.!]?$/i.test(input) && input.length <= 2000) {
        const scriptChange=s.hosted&&/\b(script|spoken|voiceover|wording|narration|linya)\b/i.test(input);
        return { phase:scriptChange?'copy_revise':'submit',request_id:randomUUID(),state:{...state,copyChanges:scriptChange?input:undefined,version:s.version+1,previousRequest:p.request_id!,
            ...(s.hosted?{output:undefined,needsPlayback:undefined,playbackId:undefined,qaBy:undefined,qaAt:undefined,acceptedAt:undefined,acceptanceId:undefined,decision:undefined,previewId:undefined,attempt:0,revisions:(s.revisions||0)+1}:{}),feedback:input,submittedAt:undefined,priorVideoId:s.videoId,videoId:undefined} };
    }
    return { phase:'clarify',state };
}

export async function updateProject(db: VideoDb, p: Project, patch: Partial<Project>) {
    const result = await db.from('veo_video_projects').update({run_after:new Date().toISOString(),issue:null,...patch})
        .eq('id',p.id).eq('revision',p.revision).select('*').maybeSingle();
    if (result.error) throw Error('Could not update production project');
    return result.data as Project | null;
}

export async function handleVideoReply(db: VideoDb, page: string, contact: string, input: string, mid: string, at: string, attachment: boolean) {
    if (!productionPages().includes(page)) return false;
    for (let i=0;i<3;i++) {
        const row = await db.from('veo_video_projects').select('*').eq('page_id',page).eq('contact_id',contact)
            .not('phase','in','(closed,stopped)').maybeSingle();
        if (row.error) throw Error('Cannot read production status');
        if (!row.data) return false;
        const p = row.data as Project;
        const patch = videoReply(p,input,mid,at,attachment);
        if(!patch)return !p.state.hosted || !attachment;
        if(await updateProject(db,p,patch))return true;
    }
    throw Error('Production status changed');
}
