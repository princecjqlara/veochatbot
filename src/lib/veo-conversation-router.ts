import type { PersistEvents, WorkspaceEvent } from './veo-events';

// Explicit server-side connections only. No project or credentials are inferred
// from a webhook, public environment variable, or previous recovery target.
export interface ConversationDatabase {
    query(sql: string, values: unknown[]): Promise<{ rows: unknown[] }>;
}

export type Route = {
    owner: string;
    tenant: string;
    page: string;
    peer: string;
    seq: string;
    key: string;
    digest: string;
};
type Lease = Route & { attempt: number };
type Receipt = { seq: string; event: WorkspaceEvent };
export interface QueueOperations {
    reserve(events: WorkspaceEvent[]): Promise<Route[]>;
    publish(receipts: Receipt[]): Promise<number>;
    pending(owner: string, after: string): Promise<Route[]>;
    claim(owner: string, limit: number): Promise<Lease[]>;
    validate(lease: Lease, event: WorkspaceEvent): Promise<boolean>;
    finish(lease: Lease, succeeded: boolean): Promise<boolean>;
    resolve(owner: string, input: (Route & {event?: WorkspaceEvent})[]): Promise<Receipt[]>;
    supports(owner: string): boolean;
}

async function scalar<T>(db: ConversationDatabase, sql: string, ...args: unknown[]): Promise<T> {
    const { rows } = await db.query(sql, args);
    const row = rows[0] as { result?: T } | undefined;
    if (rows.length !== 1 || row?.result == null) throw new Error('Missing routing result');
    return row.result;
}

export function createConversationRouter(core: ConversationDatabase, owners: ReadonlyMap<string, ConversationDatabase>) {
    const connections = new Map(owners);
    if (new Set([core, ...connections.values()]).size !== connections.size + 1) {
        throw new Error('Conversation databases must be distinct');
    }
    return conversationQueue({
        supports: owner => connections.has(owner),
        reserve: events => scalar(core, 'SELECT veo_routing.reserve($1::jsonb) AS result', JSON.stringify(events)),
        publish: receipts => scalar(core, 'SELECT veo_routing.publish($1::jsonb) AS result', JSON.stringify(receipts)),
        pending: (owner,after) => scalar(core, `SELECT coalesce(jsonb_agg(route ORDER BY seq),'[]') AS result
            FROM (SELECT seq,route FROM veo_routing.routes WHERE owner_id=$1 AND state='pending'
                  AND seq>$2 ORDER BY seq LIMIT 20) pending`, owner, after),
        claim: (owner,limit) => scalar(core, 'SELECT veo_routing.claim($1,$2) AS result', owner, limit),
        validate: (lease,event) => scalar(core, `SELECT EXISTS(
                    SELECT FROM veo_routing.routes r JOIN veo_routing.tickets t USING(seq)
                    WHERE r.seq=$1 AND r.owner_id=$2 AND r.fb_page_id=$3 AND t.attempts=$4
                    AND t.state='leased' AND t.due>now()) AS result`,
            lease.seq,lease.owner,event.p_fb_page,lease.attempt),
        finish: (lease,ok) => scalar(core,'SELECT veo_routing.finish($1,$2,$3) AS result',lease.seq,lease.attempt,ok),
        resolve: (owner,input) => scalar(connections.get(owner)!,'SELECT veo_messages.resolve($1::jsonb) AS result',JSON.stringify(input))
    });
}

export function conversationQueue(ops: QueueOperations) {
    async function resolve(routes: Route[], events?: Map<string, WorkspaceEvent>) {
        const owner = routes[0].owner;
        if (!ops.supports(owner) || routes.some(route => route.owner !== owner)) throw new Error('Owner unavailable');
        // Only the original webhook can supply a body. Recovery and drain
        // perform lookups even if a queue response contains extra fields.
        const input = routes.map(({owner,tenant,page,peer,seq,key,digest}) => {
            const pointer = {owner,tenant,page,peer,seq,key,digest};
            if (!events) return pointer;
            const event = events.get(key);
            if (!event) throw new Error('Unknown reservation');
            return {...pointer,event};
        });
        const receipts = await ops.resolve(owner,input);
        const bySequence = new Map(receipts.map(r => [r.seq, r.event]));
        if (bySequence.size !== routes.length || receipts.length !== routes.length) throw new Error('Incomplete receipt');
        return routes.map(route => {
            const event = bySequence.get(route.seq);
            if (!event || event.p_key !== route.key) throw new Error('Event mismatch');
            return { ...route, event };
        });
    }

    async function publish(receipts: Awaited<ReturnType<typeof resolve>>) {
        const approved = await ops.publish(receipts);
        if (approved !== receipts.length) throw new Error('Unconfirmed write');
    }

    const persist: PersistEvents = async (events, signal) => {
        signal.throwIfAborted();
        const routes = await ops.reserve(events);
        const byKey = new Map(events.map(event => [event.p_key, event]));
        if (!Array.isArray(routes) || new Set(routes.map(r=>r.key)).size !== routes.length ||
            new Set(routes.map(r=>r.seq)).size !== routes.length || routes.some(r=>!byKey.has(r.key))) {
            throw new Error('Invalid routing reservations');
        }
        const groups = new Map<string, Route[]>();
        for (const route of routes) {
            const group = groups.get(route.owner) ?? [];
            group.push(route);
            groups.set(route.owner, group);
        }
        // Healthy groups can finish even when another owner is offline. One
        // negative acknowledgment asks for redelivery of the whole signed batch.
        let failed = false;
        for (const group of groups.values()) {
            signal.throwIfAborted();
            try {
                const verified = await resolve(group, byKey);
                signal.throwIfAborted();
                await publish(verified);
            } catch { failed = true; }
        }
        if (failed) throw new Error('Incomplete sharded delivery');
    };

    // A lost acknowledgment can be reconciled from the owner's immutable row.
    // If the write never arrived, wait for webhook redelivery. Never skip a gap.
    async function reconcile(owner: string, after = '0', leased?: Route[]) {
        const routes = leased ?? await ops.pending(owner,after);
        if (routes.some(r=>r.owner!==owner)) throw new Error('Recovery owner mismatch');
        let recovered = 0;
        for (const route of routes) {
            try {
                await publish(await resolve([route]));
                recovered++;
            } catch { /* Keep missing or inconsistent rows pending for investigation. */ }
        }
        return { recovered, unresolved: routes.length - recovered, cursor: routes.at(-1)?.seq ?? after };
    }

    // Process one bounded lease per owner. Keep the handler injectable so the
    // isolated rehearsal cannot send a message or change a production contact.
    async function drain(owner: string, handle: (event: WorkspaceEvent) => Promise<void>, limit = 20) {
        if (!ops.supports(owner)) throw new Error('Owner unavailable');
        const leases = await ops.claim(owner,limit);
        if (leases.some(lease=>lease.owner!==owner)) throw new Error('Lease owner mismatch');
        let processed = 0;
        for (const lease of leases) {
            let ok = false;
            try {
                const [verified] = await resolve([lease]);
                const valid = await ops.validate(lease,verified.event);
                if (!valid) throw new Error('Stale lease');
                await handle(verified.event);
                ok = true;
            } catch { /* Retry the same owner with the same event identity. */ }
            const finished = await ops.finish(lease,ok);
            if (!finished) throw new Error('Lease changed');
            if (ok) processed++;
        }
        return { processed, deferred: leases.length - processed };
    }
    return { persist, reconcile, drain };
}
