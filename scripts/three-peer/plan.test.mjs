import { expect, it } from 'vitest';
import { plan } from './plan.mjs';

const input = (measure = () => ({}), baseBytes = [0, 0, 0]) => ({
    baseBytes,
    buckets: Array.from({ length: 1024 }, (_, slot) => ({
        slot, contacts: 0, messages: 0, bytes: 0, activity: 0, ...measure(slot)
    }))
});

it('balances even empty slots across peers without a preferred database', () => {
    const { owners } = plan(input());
    expect([1, 2, 3].map(peer => owners.filter(owner => owner === peer).length)).toEqual([342, 341, 341]);
});

it('includes fixed storage once and compensates for it when placing movable bytes', () => {
    const { loads } = plan(input(() => ({ bytes: 10 }), [3200, 1200, 0]));
    expect(loads.map(load => load.bytes)).toEqual([4880, 4880, 4880]);
});

it.each(['contacts', 'messages', 'bytes', 'activity', 'orders', 'payments', 'linked'])('separates heavy slots by %s alone', key => {
    const { owners } = plan(input(slot => ({ [key]: slot % 3 === 0 && slot < 9 ? 10000 : 1 })));
    expect(new Set([owners[0], owners[3], owners[6]]).size).toBe(3);
});

it('balances mixed workloads independently of query order and accounts for each slot once', () => {
    const data = input(slot => ({
        contacts: (slot * 31) % 17, messages: slot % 33, bytes: 100000 * (slot % 27), activity: slot % 8
    }), [2000000, 0, 1000000]);
    const original = structuredClone(data);
    const result = plan(data);
    expect(data).toEqual(original);
    expect(plan({ ...data, buckets: [...data.buckets].reverse() })).toEqual(result);
    const expected = data.baseBytes.map(bytes => ({ contacts: 0, messages: 0, bytes, activity: 0 }));
    expect(result.owners).toHaveLength(1024);
    for (const bucket of data.buckets) {
        const load = expected[result.owners[bucket.slot] - 1];
        for (const key of Object.keys(load)) load[key] += bucket[key];
    }
    expect(result.loads).toEqual(expected);
    for (const key of Object.keys(expected[0])) {
        const values = expected.map(load => load[key]);
        expect(Math.max(...values) / Math.min(...values)).toBeLessThan(1.02);
    }
});

it('rejects incomplete or ambiguous slots, invalid measurements and unsafe totals', () => {
    const data = input();
    expect(() => plan({ ...data, buckets: data.buckets.slice(1) })).toThrow(/1024/);
    expect(() => plan({ ...data, baseBytes: [0, 0] })).toThrow(/baseBytes/);
    expect(() => plan({ ...data, baseBytes: new Array(3) })).toThrow(/baseBytes/);
    for (const invalid of [{ slot: 1 }, { slot: 1024 }, { slot: -1 }, { contacts: undefined },
        { activity: -1 }, { messages: 0.5 }, { bytes: NaN }, { bytes: '1000' }]) {
        expect(() => plan(input(slot => slot === 0 ? invalid : {}))).toThrow();
    }
    expect(() => plan(input(() => ({ bytes: 1 }), [Number.MAX_SAFE_INTEGER, 0, 0]))).toThrow(/total bytes/);
});
