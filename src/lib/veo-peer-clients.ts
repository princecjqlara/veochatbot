import { createHash } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseAvailabilityGate } from './supabase-availability';
import { supabaseFetch } from './supabase-fetch';
import { assertVeoDatabaseUrl } from './veo-database-scope';
import { customerDestination } from './veo-customer-shards.mjs';
import { SHARD_OWNER, THIRD_HISTORY_OWNER } from './veo-shard-history.mjs';
import { createPeerMap } from './veo-peer-map.mjs';

export type PeerMapInput = Parameters<typeof createPeerMap>[0];
export type PeerIdentity = Parameters<ReturnType<typeof createPeerMap>['route']>[0];
export type PeerRoute = ReturnType<ReturnType<typeof createPeerMap>['route']>;
export type PeerId = PeerRoute['owner'];
export type PeerClients = ReturnType<typeof createPeerClients>;
type Client = SupabaseClient<any, 'public', any>;
type Destination = { url: string; secret: string };
const budgets = { default: 4, access: 4, login: 4, team: 2, interactive: 4, ingest: 4, calendar: 2, reports: 2, receipts: 2 };
export type PeerPurpose = keyof typeof budgets;

// Same restored project as the inspected server catalog. Earlier migration
// targets also pass the legacy database scope check, so pin this peer separately.
const firstProject = 'fxjqwcqeyjfrfnkavjqc';

function requireServer() {
    const env = process.env;
    if (typeof window !== 'undefined' || env.VEO_THREE_PEER_CLIENTS_ENABLED !== 'true'
        || env.VEO_WORKSPACE_ENABLED !== 'true' || env.VEO_PAGE_SCOPE_ENFORCED !== 'true'
        || env.VEO_DATABASE_RECOVERY_MODE !== 'false' || env.VEO_LOCAL_TEST === 'true'
        || env.VEO_LOCAL_BACKEND === 'true' || env.VEO_SHARD_02_READS !== 'true' || env.VEO_SHARD_03_READS !== 'true') {
        throw new Error('Three-peer access disabled');
    }
}

// Opaque keys are checked by the hosted endpoint. Legacy JWT claims can
// additionally rule out the wrong role or project before sending the request.
function validServiceKey({ url, secret }: Destination) {
    if (/^sb_secret_[a-zA-Z0-9_-]+$/.test(secret)) return true;
    try {
        const parts = secret.split('.');
        if (parts.length !== 3 || !parts.every(part => /^[\w-]+$/.test(part))) return false;
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        return claims.role === 'service_role' && claims.ref === new URL(url).hostname.split('.')[0];
    } catch { return false; }
}

function destinations(): Record<PeerId, Destination> {
    const env = process.env;
    const url = env.NEXT_PUBLIC_SUPABASE_URL ?? env.SUPABASE_URL;
    if (env.VEO_DATABASE_PROJECT_REF !== firstProject || url !== 'https://' + firstProject + '.supabase.co') {
        throw new Error('Unexpected peer project');
    }
    assertVeoDatabaseUrl(url);
    const peers = {
        1: { url, secret: env.SUPABASE_SERVICE_ROLE_KEY ?? '' },
        2: customerDestination(SHARD_OWNER),
        3: customerDestination(THIRD_HISTORY_OWNER)
    };
    const entries = Object.values(peers);
    if (new Set(entries.map(p => p.url)).size !== 3 || new Set(entries.map(p => p.secret)).size !== 3
        || !entries.every(validServiceKey)) throw new Error('Invalid peer credentials');
    return peers;
}

// Snapshot once so the digest and resolver see the same arrays. The offline
// placement proposal has no active generations and cannot serve as this map.
function snapshot(input: PeerMapInput) {
    if (!Array.isArray(input?.owners) || !Array.isArray(input.epochs)
        || input.owners.length !== 1024 || input.epochs.length !== 1024) throw new Error('Invalid peer map');
    const copy = { owners: Array.from(input.owners), epochs: Array.from(input.epochs) };
    const map = createPeerMap(copy);
    const digest = createHash('sha256').update(JSON.stringify(copy)).digest('hex');
    return { map, digest };
}

export function peerMapDigest(input: PeerMapInput): string {
    return snapshot(input).digest;
}

// Create once per approved map. Authorization and a transactional generation
// check still belong in every destination RPC. No implicit peer or failover.
export function createPeerClients(input: PeerMapInput) {
    requireServer();
    const { map, digest } = snapshot(input);
    function checkActive() {
        requireServer();
        if (process.env.VEO_THREE_PEER_MAP_SHA256 !== digest) throw new Error('Unapproved peer map');
    }
    checkActive();
    const peers = destinations();
    const gates = new Map<string, typeof fetch>();
    const clients = new Map<string, Client>();

    function clientForOwner(owner: PeerId, purpose: PeerPurpose = 'default', signal?: AbortSignal): Client {
        checkActive();
        signal?.throwIfAborted();
        if (![1, 2, 3].includes(owner) || typeof purpose !== 'string' || !Object.hasOwn(budgets, purpose)) {
            throw new Error('Invalid peer or purpose');
        }
        const key = owner + '/' + purpose;
        const cached = clients.get(key);
        if (cached && !signal) return cached;
        const { url, secret } = peers[owner];
        const gate = gates.get(key) ?? createSupabaseAvailabilityGate(supabaseFetch, budgets[purpose]);
        gates.set(key, gate);
        const client = createClient(url, secret, {
            auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
            global: {
                fetch: (input, init) => {
                    checkActive();
                    const endpoint = new URL(input instanceof Request ? input.url : String(input));
                    if (endpoint.origin !== url || !endpoint.pathname.startsWith('/rest/v1/')) {
                        throw new Error('Unexpected peer endpoint');
                    }
                    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
                    return gate(input, {
                        ...init, redirect: 'error', cache: 'no-store',
                        signal: signal && requestSignal ? AbortSignal.any([signal, requestSignal]) : signal ?? requestSignal
                    });
                }
            }
        });
        if (!signal) clients.set(key, client);
        return client;
    }

    function route(identity: PeerIdentity): PeerRoute {
        checkActive();
        return map.route(identity);
    }

    function resolve(identity: PeerIdentity, candidate: PeerRoute, purpose?: PeerPurpose, signal?: AbortSignal) {
        const current = map.assertCurrent(identity, candidate);
        return { route: current, client: clientForOwner(current.owner, purpose, signal) };
    }

    return Object.freeze({ route, resolve, clientForOwner });
}
