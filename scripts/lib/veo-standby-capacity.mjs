import {storageGate} from './veo-headroom.mjs';

// Estimate the most that moving bytes 1:1 could achieve. No destination is
// eligible for placement on the strength of this estimate.
export function standbyScenario(hosts, sample, floor) {
    const positive = n => Number.isSafeInteger(n) && n > 0;
    if (hosts.length !== 2 || !positive(floor) || !sample?.available ||
        !positive(sample.database_bytes) || !positive(sample.disk_size_bytes) ||
        !Number.isSafeInteger(sample.disk_available_bytes) || sample.disk_available_bytes < 0 ||
        sample.disk_available_bytes > sample.disk_size_bytes) throw Error('Incomplete measurements');
    const balance = (used, rate) => {
        if (!positive(used) || !positive(rate) || rate < floor) throw Error('Invalid growth rate or allocation');
        return storageGate(used).optionalWorkRemainingBytes - 7 * rate - 1;
    };
    const reduction = hosts.reduce((sum, host) =>
        sum + Math.max(0, -balance(host.bytes, host.growth?.stress_daily_bytes)), 0);
    const room = balance(sample.database_bytes, floor);
    return {
        sample,
        diskPressure: sample.disk_available_bytes <= Math.max(512 * 1048576, sample.disk_size_bytes * 0.3),
        activeReductionBytes: reduction,
        standbyRoomAfterReserveBytes: Math.max(0, room),
        shortfallAtEqualSizeBytes: Math.max(0, reduction - room)
    };
}
