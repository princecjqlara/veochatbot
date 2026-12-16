import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseStorageMetrics, readStorageMetrics, requireStorageForOptionalWork, requireStorageForReceipt, requireStorageForBulkImport, requireCapacityForMaintenance } from '../veo-storage-health';
const metrics = 'node_filesystem_size_bytes{mountpoint="/",device="root"} 1000\nnode_filesystem_avail_bytes{device="root",mountpoint="/"} 1\nnode_filesystem_size_bytes{device="data",mountpoint="/data"} 2e9\nnode_filesystem_avail_bytes{mountpoint="/data",device="data"} 1.5e9\npg_wal_size_mb{service_type="postgresql"} 64';
beforeEach(() => {
    vi.stubEnv('VEO_LOCAL_BACKEND', 'false');
    vi.stubEnv('VEO_PAGE_SCOPE_ENFORCED', 'true');
    vi.stubEnv('VEO_DATABASE_PROJECT_REF', 'mjuluaqrvbnycisnarzi');
});
afterEach(() => { vi.unstubAllGlobals();vi.unstubAllEnvs(); });
it('uses the actual data disk, including reserved space, rather than database size or the OS volume', () => {
    expect(parseStorageMetrics(metrics)).toEqual({ available: true, disk_size_bytes: 2000000000, disk_available_bytes: 1500000000, wal_bytes: 67108864, resource_metrics_available: false });
    expect(() => parseStorageMetrics('node_filesystem_size_bytes{mountpoint="/"} 1000')).toThrow('unavailable');
    expect(() => parseStorageMetrics(metrics + '\nnode_filesystem_size_bytes{mountpoint="/data"} 3e9')).toThrow('Ambiguous');
});
it('never treats failed, empty or impossible metrics as a healthy disk', async () => {
    expect(() => parseStorageMetrics(metrics.replace('1.5e9', '3e9'))).toThrow('unavailable');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://mjuluaqrvbnycisnarzi.supabase.co');vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'private-metric-key');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    await expect(readStorageMetrics()).rejects.toThrow('temporarily unavailable');
});
it('sends metric credentials only to the configured project and bounds the read', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://mjuluaqrvbnycisnarzi.supabase.co');vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'private-metric-key');
    const fetcher = vi.fn(async (_url, _init) => new Response(metrics));vi.stubGlobal('fetch', fetcher);
    expect((await readStorageMetrics()).available).toBe(true);
    const [url, init] = fetcher.mock.calls[0];expect(url.hostname).toBe('mjuluaqrvbnycisnarzi.supabase.co');expect(url.toString()).not.toContain('private-metric-key');expect(init.signal).toBeInstanceOf(AbortSignal);
});
it('rejects a mismatched project before sending metric credentials', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL','https://other.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY','private-metric-key');
    const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
    await expect(readStorageMetrics()).rejects.toThrow('configured Supabase project');
    expect(fetcher).not.toHaveBeenCalled();
});
it('pauses optional growth on critical, stale, incomplete or unavailable health', async () => {
    for (const result of [{ error: { message: 'offline' } }, { data: {} }, { data: { optional_work_paused: true } }]) await expect(requireStorageForOptionalWork({ rpc: async () => result })).rejects.toMatchObject({ code: 'STORAGE_ATTENTION', status: 503 });
    expect(await requireStorageForOptionalWork({ rpc: async () => ({ data: { optional_work_paused: false } }) })).toEqual({ optional_work_paused: false });
});
it.each(['healthy', 'warning', 'unknown'])('accepts bounded receipt uploads during a bulk pause with %s storage', async status => {
    const state = { status, database_bytes: 338900659, optional_work_paused: true, resource_pressure: true, metrics_fresh: false, maintenance_healthy: false };
    expect(await requireStorageForReceipt({ rpc: async () => ({ data: state }) })).toEqual(state);
    await expect(requireStorageForOptionalWork({ rpc: async () => ({ data: state }) })).rejects.toMatchObject({ status: 503 });
});
it('requires fresh physical headroom above the bulk budget or with unavailable capacity', async () => {
    for (const result of [{ error: { message: 'offline' } }, { data: {} },
        { data: { status: 'unknown', database_bytes: null } },
        { data: { status: 'critical', database_bytes: 338900659 } },
        { data: { status: 'healthy', database_bytes: 400000000 } }]) {
        await expect(requireStorageForReceipt({ rpc: async () => result })).rejects.toMatchObject({ code: 'STORAGE_ATTENTION', status: 503 });
    }
});
it('reserves safe physical headroom for receipts while a full bulk budget stays paused', async () => {
    const state = { status: 'critical', database_bytes: 470000000, optional_work_paused: true,
        metrics_fresh: true, disk_size_bytes: 2077073408, disk_available_bytes: 1262624768 };
    const db = { rpc: async () => ({ data: state }) };
    expect(await requireStorageForReceipt(db)).toBe(state);
    await expect(requireStorageForOptionalWork(db)).rejects.toMatchObject({ code: 'STORAGE_ATTENTION' });
    await expect(requireStorageForBulkImport(db)).rejects.toMatchObject({ code: 'STORAGE_ATTENTION' });
});
it('blocks low, stale, missing and impossible physical headroom above the bulk cutoff', async () => {
    const state = { status: 'critical', database_bytes: 470000000, metrics_fresh: true,
        disk_size_bytes: 2077073408, disk_available_bytes: 1262624768 };
    for (const patch of [{ metrics_fresh: false }, { disk_available_bytes: 536870912 },
        { disk_available_bytes: 600000000 }, { disk_available_bytes: null }, { disk_available_bytes: 3000000000 },
        { disk_size_bytes: 0 }, { disk_size_bytes: undefined }, { disk_available_bytes: NaN }]) {
        await expect(requireStorageForReceipt({ rpc: async () => ({ data: { ...state, ...patch } }) })).rejects.toMatchObject({ code: 'STORAGE_ATTENTION' });
    }
});
it('honors low physical disk space even if the data budget status is healthy', async () => {
    await expect(requireStorageForReceipt({ rpc: async () => ({ data: { status: 'healthy', database_bytes: 100000000,
        metrics_fresh: true, disk_size_bytes: 2000000000, disk_available_bytes: 200000000 } }) })).rejects.toThrow('free disk space');
});
it('pauses bulk growth at the warning threshold while preserving upkeep and receipt intake', async () => {
    vi.stubEnv('VEO_SHARD_02_READS','false');
    const state = { status: 'warning', database_bytes: 350000000, optional_work_paused: false };
    const database = { rpc: async () => ({ data: state }) };
    await expect(requireStorageForBulkImport(database)).rejects.toMatchObject({ code: 'STORAGE_ATTENTION' });
    expect(await requireStorageForOptionalWork(database)).toBe(state);
    expect(await requireStorageForReceipt(database)).toBe(state);
    expect(await requireStorageForBulkImport({ rpc: async () => ({ data: { ...state, database_bytes: 349999999 } }) })).toMatchObject({ database_bytes: 349999999 });
});
it('reserves growth headroom for receipts when either database lacks room or telemetry',async()=>{
    for(const growth of [null,{}, {owner_fresh:false,pause_imports:false},{owner_fresh:true,pause_imports:true}]){
        const data={status:'healthy',optional_work_paused:false,database_bytes:310000000,growth};
        const db={rpc:async()=>({data})};
        await expect(requireStorageForBulkImport(db)).rejects.toMatchObject({code:'STORAGE_ATTENTION'});
        expect(await requireStorageForReceipt(db)).toBe(data);
    }
});
it('requires a paired checkpoint in a sharded deployment even on a legacy status response',async()=>{
    vi.stubEnv('VEO_SHARD_02_READS','true');
    const state={optional_work_paused:false,database_bytes:280000000};
    const db=(data:object)=>({rpc:async()=>({data})});
    await expect(requireStorageForBulkImport(db(state))).rejects.toMatchObject({code:'STORAGE_ATTENTION'});
    expect(await requireStorageForBulkImport(db({...state,growth:{owner_fresh:true,pause_imports:false}}))).toMatchObject(state);
});
it('does not start bulk imports with missing or invalid capacity measurements', async () => {
    for (const database_bytes of [undefined, null, -1, 0, 1.5, NaN, Infinity]) {
        await expect(requireStorageForBulkImport({ rpc: async () => ({ data: { optional_work_paused: false, database_bytes } }) })).rejects.toMatchObject({ code: 'STORAGE_ATTENTION' });
    }
});
it('lets bounded financial upkeep recover during a bulk pause without requiring prior maintenance success', async () => {
    const state = { status: 'critical', database_bytes: 470000000, optional_work_paused: true, maintenance_healthy: false,
        metrics_fresh: true, disk_size_bytes: 2077073408, disk_available_bytes: 1262624768,
        resource_metrics_fresh: true, resource_pressure: false };
    const db = { rpc: async () => ({ data: state }) };
    expect(await requireCapacityForMaintenance(db)).toBe(state);
    await expect(requireStorageForOptionalWork(db)).rejects.toMatchObject({ code: 'STORAGE_ATTENTION' });
    await expect(requireStorageForBulkImport(db)).rejects.toMatchObject({ code: 'STORAGE_ATTENTION' });
});
it('keeps financial upkeep paused for workload pressure, stale measurements and low physical space', async () => {
    const state = { status: 'healthy', database_bytes: 100000000, metrics_fresh: true,
        disk_size_bytes: 2077073408, disk_available_bytes: 1262624768, resource_metrics_fresh: true, resource_pressure: false };
    for (const patch of [{ resource_metrics_fresh: false }, { resource_pressure: true }, { resource_pressure: undefined },
        { metrics_fresh: false }, { disk_available_bytes: 200000000 }, { disk_available_bytes: undefined }]) {
        await expect(requireCapacityForMaintenance({ rpc: async () => ({ data: { ...state, ...patch } }) })).rejects.toMatchObject({ code: 'DATABASE_PRESSURE' });
    }
    await expect(requireCapacityForMaintenance({ rpc: async () => ({ error: { message: 'offline' } }) })).rejects.toMatchObject({ status: 503 });
});
