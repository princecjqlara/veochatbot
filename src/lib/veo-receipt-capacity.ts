/** The app's bulk data budget is separate from physical disk capacity.
 * Small receipt records can use the reserved space while bulk growth stays
 * paused. Above the budget cutoff, require fresh, conservative disk headroom.
 */
export function physicalStorageHeadroom(state: any): boolean | null {
    const size = state?.disk_size_bytes, free = state?.disk_available_bytes;
    const measured = state?.metrics_fresh === true && Number.isSafeInteger(size) && size > 0 &&
        Number.isSafeInteger(free) && free >= 0 && free <= size;
    return measured ? free > 536870912 && free / size > 0.30 : null;
}

export function receiptStorageAvailability(state: any): { available: boolean; reason: 'unavailable' | 'disk_full' | null } {
    if (!state || !['healthy', 'warning', 'critical', 'unknown'].includes(state.status) ||
        !Number.isSafeInteger(state.database_bytes) || state.database_bytes <= 0) return { available: false, reason: 'unavailable' };
    const headroom = physicalStorageHeadroom(state);
    if (headroom === false) return { available: false, reason: 'disk_full' };
    if ((state.status === 'critical' || state.database_bytes >= 400000000) && headroom !== true) return { available: false, reason: 'unavailable' };
    return { available: true, reason: null };
}
