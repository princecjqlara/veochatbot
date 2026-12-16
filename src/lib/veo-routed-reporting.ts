import type { WorkspaceEvent } from './veo-events';
import { resolveSealed } from './veo-conversation-transport';
import type { Route as InboxRoute } from './veo-conversation-router';
import { readHistoryBatch, SHARD_OWNER, THIRD_HISTORY_OWNER } from './veo-shard-history.mjs';

type Route = InboxRoute & {batch?: string};
type Message = { s: string; r: string; m?: string; t?: string; a?: boolean; route?: Route };
type ExportEvent = { occurred_at: string; event_key: string; messages: Message[] };
type Source = { sender: string; id: string; at: string; text: string | null; route?: Route };
type Check = () => PromiseLike<{data: unknown; error: unknown}>;

function requireValid(ok: unknown): asserts ok {
    if (!ok) throw new Error('Incomplete routed history');
}

async function load(routes: Route[], original: unknown, recheck: Check, request?: AbortSignal) {
    const messages = new Map<string,{message:Message;event:WorkspaceEvent}>();
    if (!routes.length) return messages;
    try {
        // Returning unresolved pointers would silently omit message bodies.
        requireValid(process.env.VEO_SHARD_02_READS === 'true');
        const timeout = AbortSignal.timeout(25000);
        const signal = request ? AbortSignal.any([timeout,request]) : timeout;
        const before = JSON.stringify(original);
        // Separate the two ciphertext formats before batching. A report can span both.
        // Only sealed history batches may use Database 3. Never drop an unknown owner.
        requireValid(routes.every(r=>r.owner===SHARD_OWNER ||
            (r.owner===THIRD_HISTORY_OWNER && !!r.batch && process.env.VEO_SHARD_03_READS==='true')));
        const groups=[routes.filter(r=>!r.batch),routes.filter(r=>r.batch && r.owner===SHARD_OWNER),
            routes.filter(r=>r.owner===THIRD_HISTORY_OWNER)];
        for (const group of groups) for (let i=0; i<group.length; i+=25) {
            const slice = group.slice(i,i+25);
            // The reader constructs a strict allowlist. Even an unexpected
            // field on a pointer cannot turn this operation into a write.
            const pointers = slice.map(({seq,key,peer,page,tenant,digest,owner})=>({seq,key,peer,page,tenant,digest,owner}));
            const rows = slice[0].batch ? await readHistoryBatch(slice,signal) : await resolveSealed(SHARD_OWNER,pointers,signal);
            requireValid(rows.length===slice.length);
            for (const [index,{seq,event}] of rows.entries()) {
                const route = slice[index];
                const payload = event.p_payload as {object?:string;entry?:Array<Record<string,any>>};
                const e = payload?.entry?.[0];
                requireValid(e && payload.object==='page' && payload.entry?.length===1 && e.id===event.p_fb_page);
                const channel = e.messaging ? 'messaging' : 'standby';
                const m = e[channel]?.[0];
                requireValid(seq===route.seq && event.p_key===route.key && !messages.has(seq)
                    && route.key.startsWith(e.id+':'+channel+':') && e[channel].length===1 && m?.message);
                const s=m.sender?.id, r=m.recipient?.id, mid=m.message.mid;
                requireValid((s===route.peer && r===e.id) || (s===e.id && r===route.peer));
                requireValid(!mid || route.key===e.id+':'+channel+':'+mid);
                const message={s,r,m:mid,t:m.message.text,a:Array.isArray(m.message.attachments) && m.message.attachments.length>0};
                messages.set(seq,{message,event});
            }
        }
        const fresh=await recheck();
        signal.throwIfAborted();
        requireValid(!fresh.error && JSON.stringify(fresh.data)===before);
        return messages;
    } catch {
        // Avoid persisting customer content, ciphertext or transport errors.
        throw new Error('Verified routed history unavailable. Retry the report.');
    }
}

export async function resolveExportHistory(batch:{events:ExportEvent[]},page:string,fb:string,recheck:Check) {
    const routes:Route[]=[];
    for(const event of batch.events) for(const m of event.messages) {
        if (!m.route) continue;
        requireValid(m.route.page===page && m.route.key===event.event_key);
        routes.push(m.route);
    }
    const found=await load(routes,batch,recheck);
    return batch.events.map(event=>({...event,messages:event.messages.map(m=>{
        if (!m.route) return m;
        const restored=found.get(m.route.seq)?.message;
        requireValid(restored && restored.s===m.s && restored.r===m.r && (m.s===fb || m.r===fb));
        return restored;
    })}));
}

export async function resolveDemographicHistory(sources:{messages:Source[]},recheck:Check) {
    const found=await load(sources.messages.flatMap(m=>m.route?[m.route]:[]),sources,recheck);
    return sources.messages.map(m=>{
        const {route,...source}=m;
        if (!route) return source;
        const restored=found.get(route.seq)?.message;
        requireValid(restored && m.sender==='customer' && restored.s===route.peer
            && (restored.m||route.key)===m.id && typeof restored.t==='string' && restored.t.length>0);
        return {...source,text:Array.from(restored.t).slice(0,2500).join('')};
    });
}

export async function readRoutedMessage(page:string,key:string,check:Check,signal:AbortSignal) {
    const {data,error}=await check();
    if (error) throw error;
    if (data===null) return null;
    const {route,fb,occurred_at,received_at}=data as {route:Route;fb:string;occurred_at:string;received_at:string};
    requireValid(route.page===page && route.key===key && !!received_at);
    const records=await load([route],data,check,signal);
    const event=records.get(route.seq)?.event;
    requireValid(event && event.p_fb_page===fb && Date.parse(event.p_at)===Date.parse(occurred_at));
    return {event_key:key,page_id:page,occurred_at,received_at,status:'done',payload:event.p_payload};
}
