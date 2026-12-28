import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPeerMap } from './veo-peer-map.mjs';
import { peerMapDigest, type PeerClients, type PeerId } from './veo-peer-clients';
import { manilaPeriod, peerDayReport } from './veo-peer-report';

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const actor = uuid(1), tenant = uuid(2), page = uuid(3), other = uuid(4), empty = uuid(5);
const scope = { actor, tenant, pages: [other, page, empty], day: '2026-12-28' };
const from = '2026-12-27T16:00:00+00:00', to = '2026-12-28T16:00:00+00:00';
const input = {
    owners: Array.from({ length: 1024 }, (_, i) => i % 3 + 1),
    epochs: Array.from({ length: 1024 }, (_, i) => i + 1)
};
const { route } = createPeerMap(input);
const digest = peerMapDigest(input);
beforeEach(() => { vi.stubEnv('VEO_THREE_PEER_MAP_SHA256', digest); });
afterEach(() => vi.unstubAllEnvs());

function row(pg: string, psid: string, first_at = from, last_at = first_at) {
    const { slot, generation } = route({ tenant, page: pg, psid });
    return { page: pg, psid, slot, generation, inbound: 1, outbound: 2, first_at, last_at };
}
function fixture(entries: ReturnType<typeof row>[] = []) {
    const parts = [1, 2, 3].map(peer => ({
        peer, actor, tenant, pages: [...scope.pages], from, to, launch_at: '2026-03-01T00:00:00Z', complete: true,
        slots: input.owners.flatMap((owner, slot) => owner === peer ? [{ slot, generation: input.epochs[slot] }] : []),
        rows: entries.filter(entry => input.owners[entry.slot] === peer)
    }));
    const rpc = vi.fn(async (_name: string, { p_peer }: { p_peer: PeerId }) => ({
        data: parts[p_peer - 1], error: null as null | { code: string }
    }));
    const clientForOwner = vi.fn(() => ({ rpc }));
    const clients = { route, clientForOwner: clientForOwner as unknown as PeerClients['clientForOwner'] };
    return { parts, rpc, clientForOwner, read: (signal?: AbortSignal) => peerDayReport(clients, scope, signal), clients };
}

it('requests the same Manila day, authorized Pages and report purpose on every peer, including empty ones', async () => {
    const { read, rpc, clientForOwner } = fixture();
    const signal = new AbortController().signal;
    const report = await read(signal);
    const period = { from: '2026-12-27T16:00:00.000Z', to: '2026-12-28T16:00:00.000Z' };
    expect(report).toMatchObject({
        complete: true, scope: { ...scope, ...period, pages: [page, other, empty] },
        totals: { contacts: 0, messages: 0, inbound: 0, outbound: 0 }, rows: []
    });
    for (const peer of [1, 2, 3]) {
        expect(clientForOwner).toHaveBeenCalledWith(peer, 'reports', signal);
        expect(rpc).toHaveBeenCalledWith('veo_peer_report', { p_peer: peer, p_actor: actor, p_tenant: tenant,
            p_pages: [page, other, empty], p_from: period.from, p_to: period.to });
    }
});

it('counts contacts by Page and exact PSID, preserving microseconds and deterministic timestamp ties', async () => {
    const entries = [row(page, '2'), row(other, '2'), row(page, '02'),
        row(page, '1', '2026-12-27T16:00:00.000001Z', '2026-12-28T15:59:59.999999Z')];
    const report = await fixture(entries).read();
    expect(report.totals).toEqual({ contacts: 4, messages: 12, inbound: 4, outbound: 8 });
    expect(report.pages).toEqual([
        { page, contacts: 3, messages: 9, inbound: 3, outbound: 6 },
        { page: other, contacts: 1, messages: 3, inbound: 1, outbound: 2 },
        { page: empty, contacts: 0, messages: 0, inbound: 0, outbound: 0 }
    ]);
    expect(report.rows.map(r => [r.page, r.psid])).toEqual([[page, '02'], [page, '2'], [other, '2'], [page, '1']]);
    expect(await fixture(entries.reverse()).read()).toEqual(report);
});

it('rejects unavailable, incomplete, or denied reports instead of substituting zero', async () => {
    for (const failure of ['offline', 'denied', 'incomplete']) {
        const { rpc, parts, read } = fixture();
        if (failure === 'offline') rpc.mockRejectedValueOnce(Error('private detail'));
        if (failure === 'denied') rpc.mockResolvedValueOnce({ data: parts[0], error: { code: '42501' } });
        if (failure === 'incomplete') parts[2].complete = false;
        await expect(read()).rejects.toMatchObject({ status: failure === 'denied' ? 403 : 503 });
        expect(rpc).toHaveBeenCalledTimes(3);
    }
});

it('checks the complete 1024-slot ownership and generation proof even on empty days', async () => {
    for (const failure of ['missing', 'duplicate', 'generation', 'swapped']) {
        const { read, parts } = fixture();
        const [a, b] = parts;
        if (failure === 'missing') a.slots.pop();
        if (failure === 'duplicate') a.slots.push(b.slots.at(-1)!);
        if (failure === 'generation') a.slots[0].generation++;
        if (failure === 'swapped') [a.slots[0], b.slots[0]] = [b.slots[0], a.slots[0]];
        await expect(read()).rejects.toThrow(/Incomplete/);
    }
});

it('rejects changed report scope, unauthorized rows, stale ownership and malformed aggregates', async () => {
    for (const change of [{ actor: tenant }, { tenant: actor }, { pages: [page, other, other] },
        { from: '2026-12-27T16:00:00.000001Z' }, { to: from }, { peer: 2 }, { launch_at: from }]) {
        const { parts, read } = fixture();
        Object.assign(parts[0], change);
        await expect(read()).rejects.toThrow(/Incomplete/);
    }
    for (const change of [{ page: uuid(9) }, { generation: -1 }, { slot: -1 }, { inbound: 1.5 },
        { outbound: -1 }, { inbound: Number.MAX_SAFE_INTEGER }, { last_at: to }, { first_at: '2026-12-27T15:59:59Z' }]) {
        const entry = row(page, '012');
        const { read } = fixture([entry]);
        Object.assign(entry, change);
        await expect(read()).rejects.toThrow(/Incomplete/);
    }
    const entry = row(page, '012');
    await expect(fixture([entry, entry]).read()).rejects.toThrow(/Incomplete/);
    const { read, parts } = fixture();
    parts[input.owners[entry.slot] % 3].rows.push(entry);
    await expect(read()).rejects.toThrow(/Incomplete/);
});

it('rejects invalid dates, missing or ambiguous Pages and cancellation before attempting a query', async () => {
    const { clients, rpc, read } = fixture();
    expect(manilaPeriod('2024-02-29').from).toBe('2024-02-28T16:00:00.000Z');
    for (const change of [{ day: '2026-02-29' }, { pages: [] }, { pages: [page, page] }, { actor: '' }]) {
        await expect(peerDayReport(clients, { ...scope, ...change })).rejects.toMatchObject({ status: 400 });
    }
    await expect(read(AbortSignal.abort())).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
});
