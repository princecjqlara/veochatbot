import { conversationQueue, type QueueOperations } from './veo-conversation-router';
import { SHARD_OWNER, THIRD_HISTORY_OWNER } from './veo-shard-history.mjs';
import { customerDestination, inboxCodec } from './veo-customer-shards.mjs';
import type { WorkspaceEvent } from './veo-events';
import type { getSupabaseAdmin } from './supabase';

export function conversationWritesEnabled() {
    return process.env.VEO_WORKSPACE_ENABLED === 'true' && process.env.VEO_CONVERSATION_ROUTING === 'true';
}

export function hostedConversationQueue(db: Pick<ReturnType<typeof getSupabaseAdmin>, 'rpc'>, signal: AbortSignal) {
    const owners: string[] = [SHARD_OWNER];
    if (process.env.VEO_SHARD_03_READS === 'true') owners.push(THIRD_HISTORY_OWNER);
    async function call<T>(op: string, args: unknown): Promise<T> {
        signal.throwIfAborted();
        const { data, error } = await db.rpc('veo_conversation_queue',{p_op:op,p_args:args});
        if (error || data == null) throw new Error('Conversation queue unavailable');
        return data as T;
    }
    const ops: QueueOperations = {
        supports: owner => owners.includes(owner),
        reserve: events => call('reserve',events),
        publish: receipts => call('publish',receipts),
        pending: (owner,after) => call('pending',{owner,after}),
        claim: (owner,limit) => call('claim',{owner,limit}),
        validate: ({seq,owner,attempt},event) => call('validate',{seq,owner,attempt,page:event.p_fb_page,event}),
        finish: ({seq,attempt},succeeded) => call('finish',{seq,attempt,succeeded}),
        resolve: (owner,input) => resolveSealed(owner,input,signal)
    };
    const queue = conversationQueue(ops);
    return {...queue,owners,async recoverDue(){
        const results = await Promise.all(owners.map(async owner => {
            const {data,error}=await db.rpc('veo_recoverable_routes',{p_owner:owner});
            if(error || !Array.isArray(data)) throw new Error('Recovery queue unavailable');
            return queue.reconcile(owner,'0',data);
        }));
        return results.reduce((sum,r)=>({recovered:sum.recovered+r.recovered,unresolved:sum.unresolved+r.unresolved}),
            {recovered:0,unresolved:0});
    }};
}

export async function resolveSealed(owner: string, input: Parameters<QueueOperations["resolve"]>[1], signal: AbortSignal) {
    if (!input.length || input.length>50 || input.some(route=>route.owner!==owner)) throw new Error('Invalid message destination');
    const {url,secret} = customerDestination(owner);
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
