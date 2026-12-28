import { createHash } from 'node:crypto';

const slots = 1024;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Match veo_routing.slot(uuid,uuid,text) from 202612150020_veo_virtual_customers.
// PostgreSQL renders UUIDs in lowercase. The PSID is opaque, including any leading zeros.
export function peerSlot(tenant, page, psid) {
    if (typeof tenant !== 'string' || !uuid.test(tenant) || typeof page !== 'string' || !uuid.test(page)
        || typeof psid !== 'string' || !psid.trim() || psid.includes('\0') || !psid.isWellFormed()) {
        throw new TypeError('Invalid contact routing identity');
    }
    const key = 'veo/v1/' + tenant.toLowerCase() + '/' + page.toLowerCase() + '/' + psid;
    return createHash('sha256').update(key, 'utf8').digest().readUInt16BE(0) >>> 6;
}

// Offline candidate map only. Existing lane pins must be reconciled before cutover.
// A map check cannot replace a lease check in the destination's database transaction.
export function createPeerMap({ owners, epochs } = {}) {
    if (!Array.isArray(owners) || owners.length !== slots || !Array.isArray(epochs) || epochs.length !== slots) {
        throw new TypeError('Expected 1024 owners and epochs');
    }
    const peers = new Set();
    const routes = Array.from({ length: slots }, (_, slot) => {
        const owner = owners[slot];
        const generation = epochs[slot];
        if (!Object.hasOwn(owners, slot) || ![1, 2, 3].includes(owner)
            || !Object.hasOwn(epochs, slot) || !Number.isSafeInteger(generation) || generation < 1) {
            throw new RangeError('Invalid peer or epoch at slot ' + slot);
        }
        peers.add(owner);
        return Object.freeze({ slot, owner, generation });
    });
    if (peers.size !== 3) throw new Error('Expected all three peers');

    function route({ tenant, page, psid }) {
        return routes[peerSlot(tenant, page, psid)];
    }

    function assertCurrent(identity, candidate) {
        const current = route(identity);
        if (candidate?.slot !== current.slot || candidate.owner !== current.owner
            || candidate.generation !== current.generation) {
            throw new Error('Stale peer route');
        }
        return current;
    }

    return Object.freeze({ route, assertCurrent });
}
