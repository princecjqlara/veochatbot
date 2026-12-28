import { isDeepStrictEqual } from 'node:util';
import { createPeerMap } from '../../src/lib/veo-peer-map.mjs';
import { projection } from './project.mjs';
import { scopes } from './support.mjs';

const categories = ['tables', 'columns', 'constraints', 'indexes', 'views', 'types', 'policies', 'triggers', 'rpcs'];
const required = ['ok', 'contacts', 'calendar', 'orders', 'ingress'];
const count = n => Number.isSafeInteger(n) && n >= 0;
const three = (values, check) => Array.isArray(values) && values.length === 3
    && [0, 1, 2].every(i => check(values[i], i));

// Input is the category summary from compareCatalog, never the raw SQL objects.
function inspectCatalog(catalog, reasons) {
    for (const kind of categories) {
        const c = catalog?.[kind];
        if (!c || !count(c.total) || !count(c.matched) || !count(c.different)
            || !three(c.missing, count) || (c.total === 0 && !['types','policies'].includes(kind))) {
            reasons.add('catalog_incomplete');
            continue;
        }
        if (c.matched !== c.total || c.different || c.missing.some(n => n !== 0)) {
            reasons.add('catalog_mismatch');
        }
    }
}

// Report static prerequisites only. The caller must still recheck live leases,
// reader drain and transfer receipts transactionally. No deletion authorization
// is derived from aggregate observations or from a proposal.
export function readiness(input) {
    const { catalog, snapshot, proposal } = input ?? {};
    const reasons = new Set();
    inspectCatalog(catalog, reasons);
    if (proposal?.mode === 'simulation' || proposal?.synthetic || proposal?.scale?.synthetic || proposal?.rehearsal) {
        reasons.add('simulation');
    }
    if (proposal?.mode !== 'live' || proposal?.activationAllowed !== true) reasons.add('activation_disabled');
    if (proposal?.deleteSource || proposal?.deletionAllowed || proposal?.physicalDeletion) {
        reasons.add('automatic_deletion_forbidden');
    }
    if (!three(snapshot?.hosts, host => required.every(key => host?.[key] === true))
        || !three(proposal?.missing, (entry, i) => entry?.peer === i + 1
            && Array.isArray(entry.missing) && entry.missing.length === 0)) {
        reasons.add('peer_structure_missing');
    }
    // Offloaded history is keyed by lane. A zero pin count alone is insufficient
    // while legacy receipts still refer to those lanes.
    if ((Array.isArray(snapshot?.rows) && snapshot.rows.some(row => row?.pinned > 0 || row?.legacy > 0))
        || (Array.isArray(proposal?.peers) && proposal.peers.some(p => p?.pinnedToReview > 0 || p?.legacy > 0))) {
        reasons.add('pinned_lanes');
    }
    if (scopes.some(scope => snapshot?.support?.[scope]?.unkeyed > 0)) reasons.add('unkeyed_rows');
    const measured = snapshot?.totals?.measured_at;
    if (typeof measured !== 'string' || !Number.isFinite(Date.parse(measured)) || measured !== proposal?.measuredAt) {
        reasons.add('measurement_mismatch');
    }
    try {
        const expected = projection(snapshot);
        if (Object.keys(expected).some(key => !isDeepStrictEqual(expected[key], proposal?.[key]))) {
            reasons.add('projection_mismatch');
        }
    } catch {
        reasons.add('invalid_snapshot');
    }
    try {
        createPeerMap(proposal);
        for (const scope of scopes) {
            if (scope !== 'contact') createPeerMap({
                owners: proposal.secondaryMaps[scope], epochs: proposal.secondaryEpochs?.[scope]
            });
        }
    } catch {
        reasons.add('generation_map_missing');
    }
    return { blocked: reasons.size > 0, reasons: [...reasons] };
}
