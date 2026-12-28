import { expect, it } from 'vitest';
import { runScale } from './scale.mjs';

const owners = Array.from({ length: 1024 }, (_, slot) => slot % 3 + 1);
const blank = { contacts: 0, messages: 0, linked: 0, orders: 0, payments: 0 };
const rows = owners.map((_, slot) => ({ slot, ...blank }));
const busy = { contacts: 2, messages: 9, linked: 7, orders: 3, payments: 5 };

it('covers empty and occupied slots once, independently of snapshot order', () => {
    const sample = rows.with(0, { slot: 0, ...busy })
        .with(1, { slot: 1, ...blank, contacts: 1 })
        .with(1022, { slot: 1022, ...busy }).reverse();
    const result = runScale(sample, owners);
    expect(result).toMatchObject({
        synthetic: true, singleCopy: true, integrity: true, slots: 1024,
        peers: [
            { peer: 1, slots: 342, ...busy },
            { peer: 2, slots: 341, ...blank, contacts: 1 },
            { peer: 3, slots: 341, ...busy }
        ],
        totals: { contacts: 5, messages: 18, linked: 14, orders: 6, payments: 10 }
    });
});

it('rejects repeated slots, unknown owners and impossible local relationships', () => {
    expect(() => runScale(rows.with(1, rows[0]), owners)).toThrow(/slot/);
    expect(() => runScale(rows, owners.with(512, 0))).toThrow(/owner/);
    for (const invalid of [{ linked: 1 }, { messages: 1 }, { payments: 1 }, { orders: 1 }]) {
        expect(() => runScale(rows.with(0, { ...rows[0], ...invalid }), owners)).toThrow(/relationships/);
    }
});

it('bounds synthetic work before allocating tables', () => {
    for (const contacts of [-1, 1.25, 2_000_001]) {
        expect(() => runScale(rows.with(0, { ...rows[0], contacts }), owners)).toThrow(/count|limit/);
    }
});
