import { conversationQueue, type QueueOperations } from './veo-conversation-router';
import { SHARD_OWNER, SHARD_PROJECT } from './veo-shard-history.mjs';
import { inboxCodec } from './veo-customer-shards.mjs';
import type { WorkspaceEvent } from './veo-events';
import type { getSupabaseAdmin } from './supabase';

export function conversationWritesEnabled() {
    return process.env.VEO_WORKSPACE_ENABLED === 'true' && process.env.VEO_CONVERSATION_ROUTING === 'true';
}

export function hostedConversationQueue(db: Pick<ReturnType<typeof getSupabaseAdmin>, 'rpc'>, signal: AbortSignal) {
    async function call<T>(op: string, args: unknown): Promise<T> {
        signal.throwIfAborted();
        const { data, error } = await db.rpc('veo_conversation_queue',{p_op:op,p_args:args});
        if (error || data == null) throw new Error('Conversation queue unavailable');
        return data as T;
    }
    const ops: QueueOperations = {
        supports: owner => owner === SHARD_OWNER,
        reserve: events => call('reserve',events),
        publish: receipts => call('publish',receipts),
        pending: (owner,after) => call('pending',{owner,after}),
        claim: (owner,limit) => call('claim',{owner,limit}),
        validate: ({seq,owner,attempt},event) => call('validate',{seq,owner,attempt,page:event.p_fb_page,event}),
        finish: ({seq,attempt},succeeded) => call('finish',{seq,attempt,succeeded}),
        resolve: (owner,input) => resolveSealed(owner,input,signal)
    };
    const queue = conversationQueue(ops);
    return {...queue,async recoverDue(){
        const {data,error}=await db.rpc('veo_recoverable_routes',{p_owner:SHARD_OWNER});
        if(error || !Array.isArray(data)) throw new Error('Recovery queue unavailable');
        return queue.reconcile(SHARD_OWNER,'0',data);
    }};
}

export async function resolveSealed(owner: string, input: Parameters<QueueOperations["resolve"]>[1], signal: AbortSignal) {
    const url = 'https://' + SHARD_PROJECT + '.supabase.co';
    const secret = process.env.VEO_SHARD_02_SECRET_KEY;
    if (!secret || owner !== SHARD_OWNER || process.env.VEO_SHARD_02_PROJECT_REF !== SHARD_PROJECT ||
        process.env.VEO_SHARD_02_SUPABASE_URL !== url) throw new Error('Invalid message destination');
    const codecs = input.map(r => inboxCodec(r));
    const batch = input.map((r,i) => ({
        id:codecs[i].handle,body:r.event ? codecs[i].seal(JSON.stringify(r.event)) : undefined
    }));
    const response = await fetch(url+'/rest/v1/rpc/veo_sealed_inbox',{
        method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]),
        headers:{apikey:secret,'Content-Type':'application/json'},
        body:JSON.stringify({p_owner:owner,p_batch:batch})
    });
    if (!response.ok) throw new Error('Message destination unavailable');
    const rows = await response.json();
    if (!rows || Object.keys(rows).length !== input.length) throw new Error('Incomplete owner receipt');
    return input.map(({seq},i) => ({
        seq,event:JSON.parse(codecs[i].open(rows[codecs[i].handle])) as WorkspaceEvent
    }));
}
