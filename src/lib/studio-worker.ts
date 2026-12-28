import {hostedScripts} from './hosted-studio';
import { getAutomationPageScope } from './page-automation-scope';
import { currentReview, studioPages, detailPrompt, pendingStudioFields, type StudioReview } from './studio-review';
import type { studioClient } from './studio-client';
import { productionEnabled, productionPages } from './video-project';
import { remoteStudio } from './video-api';
import type { ChatbotContactState } from './chatbot-control';
import { assertChatbotDeliveryAllowed, ChatbotDeliveryStoppedError } from './chatbot-delivery';
import { sendMessage } from './facebook';
import { recordOutboundMessageEvent } from './outbound-message-events';
import { canAutomateReply } from './human-agent-window';
import { getSupabaseAdmin } from './supabase';
import type { PeerRoute } from './veo-peer-clients';

type DB = ReturnType<typeof getSupabaseAdmin>;
type Client = Pick<ReturnType<typeof studioClient>, 'generate'> & {requiresBrief?:boolean};

export async function processStudioRow(db: DB, client: Client, row: ChatbotContactState, route?: PeerRoute) {
    if (!route && process.env.VEO_PEER_STUDIO_ENABLED==='true') throw new Error('Missing Studio owner');
    const review = currentReview(row);
    if (!review || review.phase !== 'queued' || !row.has_clear_request || row.status !== 'active' ||
        !row.updated_at || !canAutomateReply(review.anchor)) return;
    const pageId = row.page_id, contactId = row.contact_id;
    const [page, contact] = await Promise.all([
        db.from('pages').select('fb_page_id,access_token').eq('id', pageId).maybeSingle(),
        db.from('contacts').select('psid').eq('id', contactId).eq('page_id', pageId).maybeSingle()
    ]);
    if (page.error || contact.error || !page.data?.access_token || !contact.data?.psid) throw new Error('Contact unavailable');
    const { fb_page_id: facebookPageId, access_token: accessToken } = page.data;
    const psid = contact.data.psid;
    const check = () => assertChatbotDeliveryAllowed({ supabase: db, pageId, contactId, facebookPageId, accessToken, psid,
        anchorInboundAt: review.anchor, enforceReplyWindow: true, automationEpoch: review.epoch, policyRevision: review.policy });
    // Each poll advances the queue. Never hold a webhook open during generation.
    const change = async (phase: StudioReview['phase'], next: StudioReview, updatedAt?: string) => {
        if(route){
            const {data,error}=await db.rpc('veo_peer_studio_change',{
                p_peer:route.owner,p_generation:route.generation,p_slot:route.slot,p_page:pageId,
                p_contact:contactId,p_psid:psid,p_epoch:review.epoch,p_request:review.request,
                p_phase:phase,p_stamp:updatedAt??null,p_next:next
            });
            if(error)throw new Error('Studio ownership or lease unavailable');
            return typeof data==='string'?data:undefined;
        }
        const now = new Date().toISOString();
        let query = db.from('chatbot_contact_states')
            .update({ studio_review: next, updated_at: now, ...(next.deliveredAt ? { last_bot_reply_at: next.deliveredAt } : {}) })
            .eq('page_id', pageId).eq('contact_id', contactId).eq('status', 'active')
            .eq('automation_epoch', review.epoch).eq('studio_review->>request', review.request)
            .eq('studio_review->>phase', phase);
        if (updatedAt) query = query.eq('updated_at', updatedAt);
        const result = await query.select('updated_at').maybeSingle();
        if (result.error) throw new Error('Studio queue unavailable');
        return result.data?.updated_at as string | undefined;
    };
    const stamp = await change('queued', review, row.updated_at);
    if (!stamp) return;
    try {
        if (!await productionEnabled(db,pageId)) return;
        if (productionPages().includes(pageId) && !!review.hosted!==(process.env.VEO_VIDEO_PROVIDER==='hosted_studio'))return;
        await check();
        const missing = client.requiresBrief && review.version===1 && productionPages().includes(pageId)
            ? pendingStudioFields(row.collected_details) : [];
        const copy = missing.length ? {text:detailPrompt(missing),script:null} : await client.generate(review, row.collected_details);
        if (!copy || !await productionEnabled(db,pageId)) return;
        if (!await change('queued', { ...review, phase: 'sending' }, stamp)) return;
        try {
            await check();
        } catch (error) {
            await change('sending', review);
            throw error;
        }
        // A transport timeout may mean Meta already accepted the message.
        // Never auto-replay a send whose outcome is unknown.
        const sent = await sendMessage(facebookPageId, accessToken, psid, copy.text, 'RESPONSE');
        if (!sent.message_id) throw new Error('Missing Messenger receipt');
        const deliveredAt = new Date().toISOString();
        const saved = await change('sending', { ...review, missing:missing.length ? missing : undefined, phase: missing.length ? 'input' : copy.script ? 'review' : 'failed',
            ...('binding' in copy && copy.binding ? {binding:copy.binding as import('./hosted-studio').Binding}:{}),
            messageId: sent.message_id, deliveredAt, script: copy.script || undefined,
            previousScript: copy.script ? undefined : review.previousScript });
        if (!saved) throw new Error('Studio delivery state changed');
        await recordOutboundMessageEvent(db, { pageId, contactId, messageId: sent.message_id,
            sourceType: 'chatbot', sourceName: 'Studio script V' + review.version, messageKind: 'RESPONSE' });
    } catch (error) {
        if (!(error instanceof ChatbotDeliveryStoppedError)) throw error;
    }
}

async function studioCandidates(db:DB, client?:Client):Promise<ChatbotContactState[]> {
    const scope = await getAutomationPageScope(db);
    const pages = studioPages().filter(id => (!scope || scope.includes(id)) && (client || productionPages().includes(id)));
    if (!pages.length) return [];
    const result = await db.from('chatbot_contact_states').select('*').in('page_id', pages)
        .eq('status', 'active').eq('studio_review->>phase', 'queued')
        .gt('studio_review->>anchor', new Date(Date.now() - 86340000).toISOString())
        .lt('updated_at', new Date(Date.now() - 10000).toISOString())
        .order('updated_at').limit(5);
    if (result.error) throw new Error('Unable to load the Studio queue');
    return result.data || [];
}

export async function runStudioQueue(client?: Client, localProduction=false) {
    type Work={db:DB;row:ChatbotContactState;route?:PeerRoute};
    let work:Work[];
    if(process.env.VEO_PEER_STUDIO_ENABLED==='true'){
        const {createPeerClients}=await import('./veo-peer-clients');
        const {owners,epochs,pages}=JSON.parse(process.env.VEO_PEER_INBOX_CONFIG||'{}');
        const directory=new Map<string,string>();
        for(const p of pages){
            if(!p.page||!p.tenant||directory.has(p.page))throw new Error('Invalid Page directory');
            directory.set(p.page,p.tenant);
        }
        const clients=createPeerClients({owners,epochs});
        const results=await Promise.all(([1,2,3] as const).map(async owner=>{
            const db=clients.clientForOwner(owner);
            const rows=await studioCandidates(db,client);
            if(!rows.length)return [];
            const contacts=await db.from('contacts').select('id,page_id,psid').in('id',rows.map(r=>r.contact_id));
            if(contacts.error)throw new Error('Studio contacts unavailable');
            return rows.map(row=>{
                const c=contacts.data.find(c=>c.id===row.contact_id&&c.page_id===row.page_id);
                const tenant=directory.get(row.page_id);
                if(!c||!tenant)throw new Error('Studio scope unavailable');
                const route=clients.route({tenant,page:row.page_id,psid:c.psid});
                if(route.owner!==owner)throw new Error('Studio contact assigned to another peer');
                return {db,row,route};
            });
        }));
        const candidates=results.flat();
        if(new Set(candidates.map(c=>c.row.contact_id)).size!==candidates.length)throw new Error('Duplicate Studio work');
        work=candidates.sort((a,b)=>Date.parse(a.row.updated_at!)-Date.parse(b.row.updated_at!)||
            a.row.contact_id.localeCompare(b.row.contact_id)).slice(0,5);
    }else{
        const db=getSupabaseAdmin();
        work=(await studioCandidates(db,client)).map(row=>({db,row}));
    }
    for (const {db,row,route} of work) {
        try { await processStudioRow(db, !localProduction && productionPages().includes(row.page_id) ? (process.env.VEO_VIDEO_PROVIDER==='hosted_studio'?hostedScripts(db,row.page_id):remoteStudio) : client!, row, route); }
        catch { console.error('Studio request failed. Check Studio, the VEO database and Messenger delivery status.'); }
    }
}
