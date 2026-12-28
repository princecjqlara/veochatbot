import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createPeerClients, peerMapDigest, type PeerId } from './veo-peer-clients';
import { SHARD_PROJECT } from './veo-shard-history.mjs';

// Keep the existing destination resolver and use a synthetic third project pin.
vi.mock('./veo-shard-history.mjs', async original => ({
    ...await original<typeof import('./veo-shard-history.mjs')>(),
    thirdHistoryProject: () => 'syntheticthirdshardx'
}));

const projects = ['fxjqwcqeyjfrfnkavjqc', SHARD_PROJECT, 'syntheticthirdshardx'];
const urls = projects.map(ref => 'https://' + ref + '.supabase.co');
const keys = ['sb_secret_first', 'sb_secret_second', 'sb_secret_third'];
const input = () => ({
    owners: Array.from({ length: 1024 }, (_, i) => i % 3 + 1),
    epochs: Array.from({ length: 1024 }, (_, i) => i + 1)
});
const digest = createHash('sha256').update(JSON.stringify(input())).digest('hex');
const identity = {
    tenant: '00000000-0000-4000-8000-000000000001', page: '00000000-0000-4000-8000-000000000002', psid: 'test'
};
const network = vi.fn<typeof fetch>();
beforeEach(() => {
    network.mockReset().mockImplementation(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', network);
    const env = {
        VEO_WORKSPACE_ENABLED: 'true', VEO_PAGE_SCOPE_ENFORCED: 'true', VEO_DATABASE_RECOVERY_MODE: 'false',
        VEO_LOCAL_TEST: 'false', VEO_LOCAL_BACKEND: 'false',
        VEO_THREE_PEER_CLIENTS_ENABLED: 'true', VEO_THREE_PEER_MAP_SHA256: digest,
        VEO_DATABASE_PROJECT_REF: projects[0], NEXT_PUBLIC_SUPABASE_URL: urls[0], SUPABASE_SERVICE_ROLE_KEY: keys[0],
        VEO_SHARD_02_READS: 'true', VEO_SHARD_02_PROJECT_REF: projects[1],
        VEO_SHARD_02_SUPABASE_URL: urls[1], VEO_SHARD_02_SECRET_KEY: keys[1],
        VEO_SHARD_03_READS: 'true', VEO_SHARD_03_PROJECT_REF: projects[2],
        VEO_SHARD_03_SUPABASE_URL: urls[2], VEO_SHARD_03_SECRET_KEY: keys[2]
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('routes all three owners to their pinned REST endpoints using only their own credentials', async () => {
    const peers = createPeerClients(input());
    const visited = new Set<PeerId>();
    for (let n = 0; n < 100 && visited.size < 3; n++) {
        const person = { ...identity, psid: String(n) };
        const candidate = peers.route(person);
        if (visited.has(candidate.owner)) continue;
        visited.add(candidate.owner);
        const { client, route } = peers.resolve(person, candidate, 'ingest');
        expect(client).toBe(peers.clientForOwner(route.owner, 'ingest'));
        expect(route).toEqual(candidate);
        expect((await client.rpc('veo_test')).data).toEqual({ ok: true });
        const [url, init] = network.mock.calls.at(-1)!;
        expect(String(url)).toBe(urls[route.owner - 1] + '/rest/v1/rpc/veo_test');
        expect(new Headers(init?.headers).get('apikey')).toBe(keys[route.owner - 1]);
        expect(init).toMatchObject({ redirect: 'error', cache: 'no-store' });
    }
    expect(visited.size).toBe(3);
    expect(network).toHaveBeenCalledTimes(3);
});

it.each([
    ['VEO_THREE_PEER_CLIENTS_ENABLED', undefined], ['VEO_WORKSPACE_ENABLED', 'false'],
    ['VEO_LOCAL_BACKEND', 'true'], ['VEO_LOCAL_TEST', 'true'], ['VEO_DATABASE_RECOVERY_MODE', 'true'],
    ['VEO_PAGE_SCOPE_ENFORCED', 'false'], ['VEO_SHARD_02_READS', 'false'], ['VEO_SHARD_03_READS', 'false'],
    ['VEO_DATABASE_PROJECT_REF', projects[1]], ['NEXT_PUBLIC_SUPABASE_URL', urls[0] + '/other'],
    ['VEO_SHARD_02_SUPABASE_URL', urls[2]], ['VEO_SHARD_03_PROJECT_REF', projects[1]],
    ['VEO_SHARD_03_SECRET_KEY', keys[0]], ['VEO_SHARD_02_SECRET_KEY', undefined],
    ['SUPABASE_SERVICE_ROLE_KEY', 'sb_publishable_test'], ['VEO_THREE_PEER_MAP_SHA256', undefined]
])('fails closed on an invalid %s before any request', (name, value) => {
    vi.stubEnv(name, value);
    expect(() => createPeerClients(input())).toThrow();
    expect(network).not.toHaveBeenCalled();
});

it('rejects legacy credentials for the wrong role or project', () => {
    const jwt = (ref: string, role: string) => 'test.' + Buffer.from(JSON.stringify({ ref, role })).toString('base64url') + '.test';
    for (const key of [jwt(projects[1], 'service_role'), jwt(projects[0], 'anon')]) {
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', key);
        expect(() => createPeerClients(input())).toThrow(/credentials/);
    }
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', jwt(projects[0], 'service_role'));
    expect(() => createPeerClients(input())).not.toThrow();
});

it('binds immutable owners and epochs to an independent pin and rejects stale routes', () => {
    const data = input();
    expect(peerMapDigest(data)).toBe(digest);
    const peers = createPeerClients(data);
    const route = peers.route(identity);
    data.epochs[route.slot]++;
    expect(() => createPeerClients(data)).toThrow(/Unapproved/);
    data.epochs[route.slot]--;
    data.owners[route.slot] = route.owner % 3 + 1;
    expect(() => createPeerClients(data)).toThrow(/Unapproved/);
    expect(peers.route(identity)).toEqual(route);
    expect(() => peers.resolve(identity, { ...route, generation: route.generation + 1 })).toThrow(/Stale/);
    expect(() => peers.resolve(identity, { ...route, owner: data.owners[route.slot] as PeerId })).toThrow(/Stale/);
    expect(() => peers.clientForOwner(0 as PeerId)).toThrow();
    expect(() => peers.clientForOwner(1, 'constructor' as never)).toThrow();
    expect(network).not.toHaveBeenCalled();
});

it('checks revocation even on an existing client and honors per-request cancellation', async () => {
    const peers = createPeerClients(input());
    const signal = new AbortController();
    const one = peers.clientForOwner(1, 'login', signal.signal);
    signal.abort();
    expect((await one.rpc('veo_test')).error).toBeTruthy();
    const cached = peers.clientForOwner(1, 'login');
    vi.stubEnv('VEO_THREE_PEER_MAP_SHA256', '0'.repeat(64));
    expect(() => peers.clientForOwner(1, 'login')).toThrow(/Unapproved/);
    expect((await cached.rpc('veo_test')).error).toBeTruthy();
    expect(network).not.toHaveBeenCalled();
});

it('isolates outages by peer and purpose with no retry or reassignment', async () => {
    network.mockResolvedValueOnce(Response.json({ code: '57014' }, { status: 503 }));
    const peers = createPeerClients(input());
    const busy = peers.clientForOwner(2, 'reports');
    expect((await busy.rpc('veo_test')).error).toBeTruthy();
    expect((await busy.rpc('veo_test')).error?.code).toBe('SUPABASE_CIRCUIT_OPEN');
    expect(network).toHaveBeenCalledTimes(1);
    expect((await peers.clientForOwner(2, 'access').rpc('veo_test')).error).toBeNull();
    expect((await peers.clientForOwner(3, 'reports').rpc('veo_test')).error).toBeNull();
    expect(network).toHaveBeenCalledTimes(3);
});
