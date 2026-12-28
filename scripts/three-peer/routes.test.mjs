import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';
import { createPeerMap, peerSlot } from '../../src/lib/veo-peer-map.mjs';

const tenant = 'ABCDEF10-0000-4000-8000-000000000001';
const page = '00000000-0000-4000-8000-00000000ABCD';
const contact = { tenant, page, psid: 'synthetic-0' };
const fixture = () => ({
    owners: Array.from({ length: 1024 }, (_, i) => (i % 3) + 1),
    epochs: Array.from({ length: 1024 }, (_, i) => i + 1)
});

it('matches the migration in embedded PostgreSQL, including UTF-8 and uppercase UUIDs', async () => {
    const file = new URL('../../supabase/migrations/202612150020_veo_virtual_customers.sql', import.meta.url);
    const sql = readFileSync(file, 'utf8').match(/CREATE FUNCTION veo_routing\.slot\([\s\S]*?\$\$;/)[0];
    const db = new PGlite();
    try {
        await db.exec('CREATE SCHEMA veo_routing; ' + sql);
        const examples = ['synthetic-0', '001234', '1234', ' 店/é😀 ', 'e\u0301', 'é', '9007199254740993'];
        const { rows } = await db.query(
            'SELECT psid, veo_routing.slot($1,$2,psid) AS slot FROM unnest($3::text[]) AS t(psid)',
            [tenant, page, examples]);
        expect(rows).toHaveLength(examples.length);
        for (const { psid, slot } of rows) expect(peerSlot(tenant, page, psid)).toBe(slot);
    } finally {
        await db.close();
    }
}, 30000);

it('snapshots the complete map and returns immutable per-slot routes', () => {
    const data = fixture();
    const map = createPeerMap(data);
    const slot = peerSlot(tenant, page, contact.psid);
    const expected = { slot, owner: data.owners[slot], generation: data.epochs[slot] };
    data.owners.fill(0);
    data.epochs.fill(0);
    expect(map.route(contact)).toEqual(expected);
    expect(map.assertCurrent(contact, expected)).toEqual(expected);
    expect(Object.isFrozen(map.route(contact))).toBe(true);
});

it('rejects old routes even after the original peer regains ownership', () => {
    const data = fixture();
    const first = createPeerMap(data).route(contact);
    const { slot, owner } = first;
    data.owners[slot] = owner % 3 + 1;
    data.epochs[slot]++;
    const next = createPeerMap(data);
    expect(() => next.assertCurrent(contact, first)).toThrow(/Stale/);
    data.owners[slot] = owner;
    data.epochs[slot]++;
    const current = createPeerMap(data);
    const valid = current.route(contact);
    for (const bad of [first, null, {}, { ...valid, slot: (slot + 1) % 1024 }, { ...valid, owner: 0 },
        { ...valid, generation: valid.generation + 1 }, { ...valid, generation: String(valid.generation) }]) {
        expect(() => current.assertCurrent(contact, bad)).toThrow(/Stale/);
    }
});

it('rejects invalid, lossy, or incomplete identities without falling back to a peer', () => {
    const map = createPeerMap(fixture());
    for (const bad of [{ tenant: 'unknown' }, { page: null }, { psid: 1234 }, { psid: '\0' },
        { psid: ' ' }, { psid: undefined }, { psid: '\ud800' }]) {
        expect(() => map.route({ ...contact, ...bad })).toThrow(/identity/);
    }
});

it('rejects malformed entries even outside the requested slot', () => {
    const { owners, epochs } = fixture();
    for (const bad of [null, owners.slice(1), new Array(1024), owners.map(() => 2),
        ...['1', 0, 4, null, 1.5].map(value => owners.with(0, value))]) {
        expect(() => createPeerMap({ owners: bad, epochs })).toThrow();
    }
    for (const bad of [undefined, epochs.slice(1), new Array(1024),
        ...['1', 0, -1, 1.1, NaN, 2 ** 53].map(value => epochs.with(1023, value))]) {
        expect(() => createPeerMap({ owners, epochs: bad })).toThrow();
    }
});
