import { expect, it } from 'vitest';
import { compareCatalog } from './catalog.mjs';
import { projection } from './project.mjs';
import { readiness } from './readiness.mjs';
import { allocate, scopes } from './support.mjs';

function fixture() {
    const kinds = ['tables', 'columns', 'constraints', 'indexes', 'views', 'types', 'policies', 'triggers', 'rpcs'];
    const objects = Object.fromEntries(kinds.map(k => [k, { ['a'.repeat(64)]: 'b'.repeat(64) }]));
    const catalog = compareCatalog([objects, objects, objects]);
    const measuredAt = '2026-12-28T00:00:00Z';
    const snapshot = {
        hosts: [18000, 3500, 3100].map(bytes =>
            ({ bytes, ok: true, contacts: true, calendar: true, orders: true, ingress: true })),
        archives: [{ bytes: 1024, rows: 1024 }, { bytes: 2048, rows: 1024 }],
        rows: Array.from({ length: 1024 }, (_, slot) => ({
            slot, contacts: 2, second: 1, third: 1, pinned: 0, orders: 1, payments: 1,
            messages: 5, linked: 2, activity: 1, legacy: 0
        })),
        totals: { measured_at: measuredAt, contacts: 2048, orders: 1024, payments: 1024,
            contact_bytes: 2048, calendar_bytes: 5120, legacy_bytes: 0, order_bytes: 1024, payment_bytes: 1024 },
        support: Object.fromEntries(scopes.map(scope => [scope, allocate([{ bytes: 129 }],
            [1, 2, 3].map(slot => ({ idx: 0, slot, n: 1 })))]))
    };
    const proposal = {
        ...projection(snapshot), measuredAt, mode: 'live', activationAllowed: true,
        epochs: Array(1024).fill(1),
        secondaryEpochs: Object.fromEntries(scopes.slice(1).map(scope => [scope, Array(1024).fill(1)]))
    };
    return { catalog, snapshot, proposal };
}

const sample = fixture();

it('a clean static check provides no deletion capability', () => {
    expect(readiness(sample)).toEqual({ blocked: false, reasons: [] });
    expect(readiness({ ...sample, proposal: { ...sample.proposal, deletionAllowed: true } }))
        .toEqual({ blocked: true, reasons: ['automatic_deletion_forbidden'] });
});

it('reports concurrent blockers even if the proposal conceals measured pins or missing structure', () => {
    const data = structuredClone(sample);
    data.snapshot.hosts[1].ingress = false;
    data.snapshot.rows[0].pinned = 1;
    data.snapshot.support.staff.unkeyed = 2;
    data.proposal.mode = 'simulation';
    data.proposal.activationAllowed = false;
    delete data.proposal.epochs;
    data.catalog.constraints.missing[2] = 1;
    delete data.catalog.triggers;
    const result = readiness(data);
    expect(result.blocked).toBe(true);
    expect(result.reasons).toEqual(expect.arrayContaining([
        'simulation', 'activation_disabled', 'catalog_mismatch', 'catalog_incomplete',
        'peer_structure_missing', 'pinned_lanes', 'unkeyed_rows', 'generation_map_missing', 'projection_mismatch'
    ]));
});

it('rejects relabeled rehearsals, incomplete epochs and a map from another snapshot', () => {
    const data = structuredClone(sample);
    data.proposal.scale = { synthetic: true };
    data.proposal.secondaryEpochs.document[9] = 0;
    data.proposal.secondaryMaps.audit.reverse();
    data.proposal.owners[1] = data.proposal.owners[1] % 3 + 1;
    data.proposal.measuredAt = '2025-05-01T00:00:00Z';
    expect(readiness(data).reasons).toEqual(expect.arrayContaining([
        'simulation', 'measurement_mismatch', 'projection_mismatch', 'generation_map_missing'
    ]));
});

it('retains the pin blocker if offloaded receipts survive after the pins disappear', () => {
    const data = structuredClone(sample);
    data.snapshot.rows[0].legacy = 1;
    data.snapshot.archives[0].rows++;
    Object.assign(data.proposal, projection(data.snapshot));
    expect(readiness(data)).toEqual({ blocked: true, reasons: ['pinned_lanes'] });
});

it('fails closed for missing evidence, sparse arrays, inconsistent counts and empty catalogs', () => {
    expect(readiness().blocked).toBe(true);
    const data = structuredClone(sample);
    data.catalog.columns = { matched: 0, total: 0, different: 0, missing: [0, 0, 0] };
    data.catalog.rpcs.different = 1;
    delete data.snapshot.hosts[2];
    data.snapshot.rows[0].orders++;
    expect(readiness(data).reasons).toEqual(expect.arrayContaining([
        'peer_structure_missing', 'catalog_incomplete', 'catalog_mismatch', 'invalid_snapshot'
    ]));
});
