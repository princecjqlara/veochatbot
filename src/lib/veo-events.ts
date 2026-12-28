import { createHash, createHmac } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from './supabase';
import { verifyWebhookSignature } from './facebook';
import { messengerTimestamp } from './messenger-timestamp';
import { veoEventReplay, replayFailureStages, peerEventClient } from './veo-event-context';
import { runBackgroundJob } from './background-run';
import { requestDeadline } from './request-deadline';
import { conversationWritesEnabled, hostedConversationQueue } from './veo-conversation-transport';

const INGEST_BATCH_SIZE = 50;
let nextIngestErrorLogAt = 0;

export type WorkspaceEvent = { p_fb_page: string; p_key: string; p_at: string; p_payload: unknown };
export type PersistEvents = (events: WorkspaceEvent[], signal: AbortSignal) => Promise<void>;

function coreWriter(signal: AbortSignal): PersistEvents {
    if (process.env.VEO_PEER_INBOX_ENABLED === 'true') {
        return async events => {
            const {peerInbox}=await import('./veo-peer-events');
            await (await peerInbox()).persist(events,signal);
        };
    }
    const db = getSupabaseAdmin(signal, 'ingest');
    if (conversationWritesEnabled()) return hostedConversationQueue(db,signal).persist;
    return async events => {
        const saved = await db.rpc('veo_ingest_events', { p_events: events });
        if (saved.error) throw Object.assign(new Error('Event persistence unavailable'), { code: saved.error.code });
    };
}

export async function receiveWorkspaceEvents(request: Request, afterPersist?: () => void, persist?: PersistEvents) {
    const raw = await request.text(), secret = process.env.FACEBOOK_APP_SECRET;
    if (!secret || !verifyWebhookSignature(raw, request.headers.get('x-hub-signature-256') || '', secret)) return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    let payload;
    try { payload = JSON.parse(raw); }
    catch { return NextResponse.json({ error: 'Invalid webhook payload' }, { status: 400 }); }
    // These app-level subscriptions share the callback, but have no workspace
    // message handler. A 503 would make Meta repeatedly redeliver ignored data.
    if (['ad_account', 'permissions', 'user', 'managed_meta_account'].includes(payload?.object)) return NextResponse.json({ received: true, ignored: payload.object });
    if (payload?.object !== 'page' || !Array.isArray(payload.entry) || payload.entry.some((entry: any) => !entry || typeof entry.id !== 'string')) {
        return NextResponse.json({ error: 'Invalid page event' }, { status: 400 });
    }
    const events: WorkspaceEvent[] = [];
    const seen = new Set<string>();
    for (const entry of payload.entry) {
        for (const key of ['messaging', 'standby', 'changes']) {
            if (entry[key] != null && !Array.isArray(entry[key])) return NextResponse.json({ error: 'Invalid page event array' }, { status: 400 });
            for (const event of entry[key] || []) {
                if (!event || typeof event !== 'object') return NextResponse.json({ error: 'Invalid page event' }, { status: 400 });
                const at = messengerTimestamp(event.timestamp ?? entry.time);
                if (at == null) continue;
                const id = `${entry.id}:${key}:${event.message?.mid || createHash('sha256').update(JSON.stringify(event)).digest('hex')}`;
                if (seen.has(id)) continue;
                seen.add(id);
                events.push({ p_fb_page: entry.id, p_key: id, p_at: new Date(at).toISOString(),
                    p_payload: { object: 'page', entry: [{ id: entry.id, time: entry.time, [key]: [event] }] } });
            }
        }
    }
    if (!events.length) return NextResponse.json({ received: true }, { status: 200 });
    try {
        await requestDeadline(async signal => {
            const write = persist ?? coreWriter(signal);
            for (let offset = 0; offset < events.length; offset += INGEST_BATCH_SIZE) {
                await write(events.slice(offset, offset + INGEST_BATCH_SIZE), signal);
            }
        }, 8000, request.signal);
        // Persistence owns acknowledgment. A failed wake leaves the durable
        // queue intact for the independent recovery worker.
        try { afterPersist?.(); }
        catch { console.warn('[WEBHOOK_WAKE] Recovery worker will pick up saved events'); }
        return NextResponse.json({ received: true }, { status: 200 });
    } catch (error) {
        // Keep enough evidence to diagnose real failures without writing an
        // event body, access token or a log entry for every repeated delivery.
        if (Date.now() >= nextIngestErrorLogAt) {
            nextIngestErrorLogAt = Date.now() + 60_000;
            const code = (error as { code?: unknown })?.code;
            console.warn('[WEBHOOK_INGEST] Persistence deferred', { code: typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'INGEST_UNAVAILABLE', events: events.length });
        }
        return NextResponse.json({ error: 'Event persistence failed; retry required' }, { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '30' } });
    }
}
export async function processWorkspaceEvents(handler: (request: NextRequest) => Promise<Response>, origin: string, processingBudgetMs = 210000, options: { maxEvents?: number } = {}) {
    if (process.env.VEO_PEER_INBOX_ENABLED === 'true') {
        const {peerInbox}=await import('./veo-peer-events');
        const inbox=await peerInbox();
        return inbox.drain(({event,subject})=>{
            const {client}=inbox.clients.resolve(subject,subject);
            return peerEventClient.run(client,()=>replayPayload(handler,origin,event.p_payload));
        },processingBudgetMs,Math.min(2000,Math.max(1,Math.floor(options.maxEvents||200))));
    }
    if (process.env.VEO_WORKSPACE_ENABLED === 'true') {
        const result = await runBackgroundJob('event-drain', () => drainWorkspaceEvents(handler, origin, processingBudgetMs, options), getSupabaseAdmin());
        return typeof result === 'number' ? result : 0;
    }
    return drainWorkspaceEvents(handler, origin, processingBudgetMs, options);
}
async function replayPayload(handler: (request: NextRequest) => Promise<Response>, origin: string, payload: unknown) {
    const body = JSON.stringify(payload);
    const signature = createHmac('sha256', process.env.FACEBOOK_APP_SECRET!).update(body).digest('hex');
    return veoEventReplay.run(true, () => handler(new NextRequest(new URL('/api/facebook/webhook', origin), { method: 'POST', body,
        headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': `sha256=${signature}` } })));
}
async function drainWorkspaceEvents(handler: (request: NextRequest) => Promise<Response>, origin: string, processingBudgetMs: number, options: { maxEvents?: number }) {
    const db = getSupabaseAdmin();
    const deadline = Date.now() + Math.max(0, Math.min(210000, processingBudgetMs));
    let processed = 0;
    const maxEvents = Math.min(2000, Math.max(1, Math.floor(options.maxEvents || 200)));
    const routed = conversationWritesEnabled() ? hostedConversationQueue(db,AbortSignal.timeout(Math.max(1,deadline-Date.now()))) : null;
    const availableOwners = new Set(routed?.owners);
    // Drain successive small leases while there is time. A single 20-event
    // lease per minute fell behind real Page traffic. The DB leases only the
    // oldest outstanding event per conversation, including across cron runs.
    // Four separate conversations can progress together; each stays serial.
    while (processed < maxEvents && Date.now() < deadline) {
        let concurrency = 4;
        if (process.env.VEO_WORKSPACE_ENABLED === 'true') {
            const health = await db.rpc('veo_storage_status');
            if (health.error || !health.data) throw new Error('Event processing capacity is temporarily unavailable');
            if (health.data.optional_work_paused !== false) concurrency = 1;
        }
        let ownerProgress = 0;
        for (const owner of availableOwners) {
            if (!routed || processed >= maxEvents || Date.now() >= deadline) break;
            try {
                const result = await routed.drain(owner,async event => {
                    if (Date.now() >= deadline) throw new Error('Worker deadline reached');
                    const response = await replayPayload(handler,origin,event.p_payload);
                    if (!response.ok) throw new Error('Retry routed event');
                },Math.min(concurrency,maxEvents-processed));
                const count = result.processed + result.deferred;
                ownerProgress += count;
                processed += count;
                if (!result.processed || result.deferred) availableOwners.delete(owner);
            } catch {
                // Keep Core progressing. The owner lease will expire independently.
                availableOwners.delete(owner);
                console.warn('[WEBHOOK_DRAIN] Remote conversation work deferred');
            }
        }
        if (processed >= maxEvents || Date.now() >= deadline) break;
        const claimed = await db.rpc('veo_claim_events', { p_limit: Math.min(concurrency === 1 ? 4 : 20, maxEvents - processed) });
        if (claimed.error) throw new Error('Event queue unavailable');
        if (!claimed.data?.length) {
            if (ownerProgress && availableOwners.size) continue;
            break;
        }
        const lanes = new Map<string, any[]>();
        for (const event of claimed.data) {
            const key = event.conversation_key || event.event_key;
            lanes.set(key, [...(lanes.get(key) || []), event]);
        }
        const jobs = [...lanes.values()];
        let cursor = 0;
        async function worker() {
            while (cursor < jobs.length) for (const event of jobs[cursor++]) {
                if (Date.now() >= deadline) {
                    const released = await db.from('veo_event_inbox').update({ status: 'queued', lease_until: null }).eq('event_key', event.event_key).eq('attempts', event.attempts);
                    if (released.error) throw new Error('Could not release an unprocessed event');
                    continue;
                }
                let failure: string | null = null;
                let retryDelay = Math.min(6 * 3600000, 30000 * 2 ** Math.min(event.attempts, 10));
                try {
                    const response = await replayPayload(handler,origin,event.payload);
                    if (!response.ok) {
                        const stage = response.headers.get('x-veo-failure-stage') || '';
                        // Replaying a credit denial repeats the entire contact and AI pipeline.
                        // Keep the event in order and retain longer exponential delays.
                        if (stage === 'reply_credits') retryDelay = Math.max(retryDelay, 10 * 60000);
                        failure = `Event processing returned ${response.status}${replayFailureStages.some(value => value === stage) ? ' at ' + stage : ''}`;
                    }
                } catch { failure = 'Event processing failed; scheduled retry'; }
                const updated = await db.from('veo_event_inbox').update({ status: failure ? 'queued' : 'done', last_error: failure, lease_until: null,
                    next_attempt_at: new Date(Date.now() + retryDelay).toISOString() }).eq('event_key', event.event_key).eq('attempts', event.attempts);
                if (updated.error) throw new Error('Could not save event processing state');
                processed++;
            }
        }
        const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
        const failed = workers.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failed) throw failed.reason;
    }
    return processed;
}
