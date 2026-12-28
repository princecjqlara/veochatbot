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

type DB = ReturnType<typeof getSupabaseAdmin>;
type Client = Pick<ReturnType<typeof studioClient>, 'generate'> & {requiresBrief?:boolean};

export async function processStudioRow(db: DB, client: Client, row: ChatbotContactState) {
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

export async function runStudioQueue(client?: Client, localProduction=false) {
    const db = getSupabaseAdmin();
    const scope = await getAutomationPageScope(db);
    const pages = studioPages().filter(id => (!scope || scope.includes(id)) && (client || productionPages().includes(id)));
    if (!pages.length) return;
    const result = await db.from('chatbot_contact_states').select('*').in('page_id', pages)
        .eq('status', 'active').eq('studio_review->>phase', 'queued')
        .gt('studio_review->>anchor', new Date(Date.now() - 86340000).toISOString())
        .lt('updated_at', new Date(Date.now() - 10000).toISOString())
        .order('updated_at').limit(5);
    if (result.error) throw new Error('Unable to load the Studio queue');
    for (const row of result.data || []) {
        try { await processStudioRow(db, !localProduction && productionPages().includes(row.page_id) ? (process.env.VEO_VIDEO_PROVIDER==='hosted_studio'?hostedScripts(db,row.page_id):remoteStudio) : client!, row as ChatbotContactState); }
        catch { console.error('Studio request failed. Check Studio, the VEO database and Messenger delivery status.'); }
    }
}
