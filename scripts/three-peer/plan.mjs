const SLOT_COUNT = 1024;
const weights = { contacts: 1, messages: 1, bytes: 4, activity: 2, orders: 1, payments: 1, linked: 1, related: 1, legacy: 1 };

function count(value, label) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`${label} must be a nonnegative safe integer`);
    }
    return value;
}

// Offline estimate only. baseBytes excludes the movable buckets to avoid counting them twice.
// activity is an event count measured over the same window for every slot.
export function plan({ buckets, baseBytes } = {}) {
    if (!Array.isArray(baseBytes) || baseBytes.length !== 3) throw new Error('Expected three baseBytes values');
    if (!Array.isArray(buckets) || buckets.length !== SLOT_COUNT) throw new Error('Expected 1024 buckets');
    const loads = Array.from(baseBytes, bytes => ({
        contacts: 0, messages: 0, bytes: count(bytes, 'baseBytes'), activity: 0
    }));
    const totals = { contacts: 0, messages: 0, bytes: 0, activity: 0 };
    for(const field of ['orders','payments','linked','related','legacy']){
        if(!buckets.some(b=>b?.[field]!==undefined))continue;
        totals[field]=0;
        for(const load of loads)load[field]=0;
    }
    const metrics=Object.keys(totals);
    for (const load of loads) totals.bytes = count(totals.bytes + load.bytes, 'total bytes');
    const seen = new Set();
    for (const bucket of buckets) {
        const slot = count(bucket?.slot, 'slot');
        if (slot >= SLOT_COUNT || seen.has(slot)) throw new Error(`Invalid or repeated slot ${slot}`);
        seen.add(slot);
        for (const key of metrics) {
            totals[key] = count(totals[key] + count(bucket[key], key), `total ${key}`);
        }
    }

    // Minimize the weighted sum of squared shares. With a fixed bucket, the
    // only term that varies by destination is its dot product with that load.
    function score(bucket, load) {
        let value = 0;
        for (const key of metrics) {
            if (totals[key]) value += weights[key] * (bucket[key] / totals[key]) * (load[key] / totals[key]);
        }
        return value;
    }
    const ranked = buckets.map(bucket => ({ bucket, size: score(bucket, bucket) }))
        .sort((a, b) => b.size - a.size || a.bucket.slot - b.bucket.slot);
    const owners = new Array(SLOT_COUNT);
    const assigned = [0, 0, 0];
    for (const { bucket } of ranked) {
        let best = 0;
        let minimum = score(bucket, loads[0]);
        for (let peer = 1; peer < loads.length; peer++) {
            const cost = score(bucket, loads[peer]);
            // Spread empty slots as well, so new contacts can land on every peer.
            if (cost < minimum || (cost === minimum && assigned[peer] < assigned[best])) {
                best = peer;
                minimum = cost;
            }
        }
        owners[bucket.slot] = best + 1;
        assigned[best]++;
        for (const key of metrics) loads[best][key] += bucket[key];
    }
    // A late slot can compensate for an earlier one. Try a bounded number of
    // swaps, retaining complete ownership and the number of slots per peer.
    const vectors=ranked.map(({bucket})=>metrics.map(key=>
        totals[key] ? Math.sqrt(weights[key])*bucket[key]/totals[key] : 0));
    const balance=loads.map(load=>metrics.map(key=>
        totals[key] ? Math.sqrt(weights[key])*load[key]/totals[key] : 0));
    for(let pass=0;pass<4;pass++){
        let changed=false;
        for(let a=0;a<ranked.length;a++){
            const left=ranked[a].bucket;
            const from=owners[left.slot]-1;
            let best=-1,minDelta=-1e-15;
            for(let b=a+1;b<ranked.length;b++){
                const to=owners[ranked[b].bucket.slot]-1;
                if(from===to)continue;
                let delta=0;
                for(let k=0;k<metrics.length;k++){
                    const shift=vectors[b][k]-vectors[a][k];
                    delta+=shift*(balance[from][k]-balance[to][k]+shift);
                }
                if(delta<minDelta){minDelta=delta;best=b;}
            }
            if(best<0)continue;
            const right=ranked[best].bucket;
            const to=owners[right.slot]-1;
            owners[left.slot]=to+1;
            owners[right.slot]=from+1;
            metrics.forEach((key,k)=>{
                const delta=right[key]-left[key];
                loads[from][key]+=delta;
                loads[to][key]-=delta;
                const shift=vectors[best][k]-vectors[a][k];
                balance[from][k]+=shift;
                balance[to][k]-=shift;
            });
            changed=true;
        }
        if(!changed)break;
    }
    return { owners, loads };
}
