import { expect, it } from 'vitest';
import { runPilot } from './pilot.mjs';

const owners = Object.freeze(Array.from({ length: 1024 }, (_, i) => i % 3 + 1));

it('isolates contact, calendar, body and ledger writes and keeps retries idempotent across handoff', () => {
    const result = runPilot(owners);
    expect(result.peers).toEqual([1, 2, 3].map(id => ({
        id, contacts: 1, calendar: 3, bodies: 3, ledger: 3, bundles: 3, cents: 300
    })));
    expect(result.duplicateWebhooks).toBe(4);
    expect(result.reroute).toEqual({ from: 1, to: 2, generation: 2, events: 3 });
    expect(result.report).toEqual({ complete: true, missing: [], totals: { contacts: 3, events: 9, cents: 900 } });
});

it('continues operations on each surviving pair and withholds incomplete merged totals', () => {
    const result = runPilot(owners.map(id => 4 - id));
    expect(result.outages).toEqual([1, 2, 3].map(id => ({ complete: false, missing: [id], totals: null })));
});

it('rejects incomplete or ambiguous routing maps without defaulting to peer 1', () => {
    for (const invalid of [owners.slice(1), owners.with(0, null), owners.with(0, 4), owners.map(() => 1)]) {
        expect(() => runPilot(invalid)).toThrow(/1024 slots/);
    }
});
