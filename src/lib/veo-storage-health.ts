import { assertVeoDatabaseUrl } from './veo-database-scope';
import { parseDatabaseResourceMetrics } from './database-resource-health';
import { physicalStorageHeadroom, receiptStorageAvailability } from './veo-receipt-capacity';

export function parseStorageMetrics(source: string) {
    const values = new Map<string, number>();
    for (const line of source.split('\n')) {
        const sample = /^(node_filesystem_size_bytes|node_filesystem_avail_bytes|pg_wal_size_mb)(?:\{([^}]*)\})?\s+([\d.eE+-]+)(?:\s|$)/.exec(line);
        if (!sample || sample[1].startsWith('node_') && !/(?:^|,)mountpoint="\/data"(?:,|$)/.test(sample[2] || '')) continue;
        const value = Number(sample[3]);if (!Number.isFinite(value) || value < 0) continue;
        if (values.has(sample[1])) throw Error('Ambiguous database disk metrics');
        values.set(sample[1], value);
    }
    const size = values.get('node_filesystem_size_bytes'), available = values.get('node_filesystem_avail_bytes');
    if (!size || available == null || available > size) throw Error('Database disk metrics unavailable');
    return { available: true, disk_size_bytes: Math.round(size), disk_available_bytes: Math.round(available), wal_bytes: values.has('pg_wal_size_mb') ? Math.round(values.get('pg_wal_size_mb')! * 1048576) : null,
        ...parseDatabaseResourceMetrics(source) };
}

export async function readStorageMetrics() {
    if (process.env.VEO_LOCAL_BACKEND === 'true') {
        const response = await fetch('http://127.0.0.1:54342/metrics', { headers: { 'x-pilot-control':process.env.VEO_LOCAL_CONTROL_SECRET || '' }, cache:'no-store', signal:AbortSignal.timeout(8000) });
        if (!response.ok) throw Error('Local database monitoring is unavailable');
        return response.json();
    }
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw Error('Database monitoring is not configured');assertVeoDatabaseUrl(url);
    const response = await fetch(new URL('/customer/v1/privileged/metrics', url), { headers: { Authorization: 'Basic ' + Buffer.from('service_role:' + key).toString('base64') }, cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw Error('Database monitoring is temporarily unavailable');
    const body = await response.text();if (body.length > 5000000) throw Error('Unexpected monitoring response');
    return parseStorageMetrics(body);
}

/** Pause optional bulk growth, never turn a skipped import into success. */
export async function requireStorageForOptionalWork(db: any) {
    const result = await db.rpc('veo_storage_status');
    if (result.error || !result.data || result.data.optional_work_paused !== false) throw Object.assign(Error('Bulk processing is paused while database storage needs attention. Existing data remains available; check Collection health.'), { status: 503, code: 'STORAGE_ATTENTION' });
    return result.data;
}

/** Financial corrections, current quotas and small receipt-source checks must
 * continue inside the reserved space. Their SQL deadlines, item leases and
 * shared concurrency lock still apply. Do not require their own upkeep to
 * have already succeeded: that would prevent recovery from a delayed run.
 */
export async function requireCapacityForMaintenance(db: any) {
    const result = await db.rpc('veo_storage_status'), state = result.data;
    if (result.error || !receiptStorageAvailability(state).available || physicalStorageHeadroom(state) !== true ||
        state.resource_metrics_fresh !== true || state.resource_pressure !== false) {
        throw Object.assign(Error('Financial upkeep is waiting for fresh disk and workload capacity. It will retry automatically.'), {
            status: 503, code: 'DATABASE_PRESSURE'
        });
    }
    return state;
}

/** Historical imports can grow faster than normal maintenance can reclaim
 * space. Reserve the warning-to-critical margin for live work and receipts.
 * Upkeep and financial calculations retain their existing pressure checks.
 */
export async function requireStorageForBulkImport(db: any) {
    const state = await requireStorageForOptionalWork(db);
    const limit = state.backend === 'local' && Number.isSafeInteger(state.database_budget_bytes) && state.database_budget_bytes > 0
        ? Math.floor(state.database_budget_bytes * 0.8) : 350_000_000;
    if (!Number.isSafeInteger(state.database_bytes) || state.database_bytes <= 0 || state.database_bytes >= limit ||
        ((state.growth !== undefined || (process.env.VEO_SHARD_02_READS === 'true' && state.backend !== 'local')) &&
            (state.growth?.pause_imports !== false || state.growth?.owner_fresh !== true))) {
        throw Object.assign(Error('Historical imports are paused to reserve storage for live clients and receipts. Check Collection health or increase database capacity.'), {
            status: 503, code: 'STORAGE_ATTENTION'
        });
    }
    return state;
}

/** Small, expiring receipt photos are required sales evidence. CPU pressure,
 * stale monitoring and delayed bulk maintenance must not disable staff intake.
 * A bulk budget warning must not claim the physical disk is full. Above the
 * bulk cutoff, require fresh disk measurements with reserved free space.
 */
export async function requireStorageForReceipt(db: any) {
    const result = await db.rpc('veo_storage_status'), state = result.data;
    const capacity = receiptStorageAvailability(state);
    if (result.error || !capacity.available) {
        throw Object.assign(Error(capacity.reason === 'disk_full'
            ? 'Receipt uploads are paused because free disk space is low. Ask your supervisor to check Collection health.'
            : 'Receipt upload availability needs a successful storage check. Try again shortly or check Collection health.'), { status: 503, code: 'STORAGE_ATTENTION' });
    }
    return state;
}
