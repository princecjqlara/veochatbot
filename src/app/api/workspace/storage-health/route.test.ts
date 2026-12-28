import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({ session: vi.fn(), rpc: vi.fn(), owner: vi.fn(), standby: vi.fn() }));
vi.mock('@/lib/veo-owner-capacity.mjs', () => ({ readOwnerCapacity: m.owner, readStandbyCapacity: m.standby }));
vi.mock('@/lib/get-session', () => ({ getSessionFromRequest: m.session }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => ({ rpc: m.rpc }) }));
import { GET } from './route';
const request = () => new NextRequest('https://veo.test/api/workspace/storage-health');
beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllEnvs(); });
it('reports active Database 3 pressure without replacing scheduled metrics',async()=>{
    for (const key of ['VEO_SHARD_02_READS','VEO_SHARD_03_READS','VEO_CUSTOMER_SHARDS_ENABLED']) vi.stubEnv(key,'true');
    vi.stubEnv('VEO_LOCAL_BACKEND','false');
    vi.stubEnv('VEO_SHARD_03_SECRET_KEY','fixture');
    m.session.mockResolvedValue({user:{id:'owner',role:'owner'}});
    const growth={owner_fresh:true,pause_imports:true};
    m.rpc.mockResolvedValueOnce({data:{growth}});
    m.standby.mockResolvedValueOnce({database_bytes:98000000,disk_available_bytes:500000000,disk_size_bytes:2000000000});
    expect(await (await GET(request())).json()).toMatchObject({growth,contact_shards:true,third_active:true,
        history_sample:null,standby_sample:{database_bytes:98000000,disk_pressure:true}});
    expect(m.owner).not.toHaveBeenCalled();
    m.rpc.mockResolvedValueOnce({data:{growth}});
    m.standby.mockRejectedValueOnce(Error('offline'));
    expect(await (await GET(request())).json()).toMatchObject({third_active:true,standby_sample:null});
});
it('fills display gaps only after owner authorization and never overrides the import pause',async()=>{
    vi.stubEnv('VEO_SHARD_02_READS','true');
    vi.stubEnv('VEO_LOCAL_BACKEND','false');
    vi.stubEnv('VEO_SHARD_03_READS','false');
    vi.stubEnv('VEO_SHARD_03_SECRET_KEY','fixture');
    m.session.mockResolvedValue({user:{id:'owner',role:'owner'}});
    m.rpc.mockResolvedValueOnce({error:{code:'42501'}});
    expect((await GET(request())).status).toBe(403);
    expect(m.owner).not.toHaveBeenCalled();
    expect(m.standby).not.toHaveBeenCalled();
    const growth={owner_fresh:false,pause_imports:true,owner:null};
    m.rpc.mockResolvedValueOnce({data:{growth}});
    m.owner.mockResolvedValueOnce({database_bytes:237721267,disk_available_bytes:600000000,disk_size_bytes:2000000000});
    m.standby.mockResolvedValueOnce({database_bytes:11450035});
    expect(await (await GET(request())).json()).toMatchObject({growth,history_sample:{database_bytes:237721267,disk_pressure:true},standby_sample:{database_bytes:11450035}});
    m.rpc.mockResolvedValueOnce({data:{growth:{owner_fresh:true}}});
    m.standby.mockRejectedValueOnce(Error('offline'));
    expect(await (await GET(request())).json()).toMatchObject({history_sample:null,standby_sample:null});
    expect(m.owner).toHaveBeenCalledTimes(1);
});
it('exposes storage measurements only to the active owner', async () => {
    m.session.mockResolvedValueOnce(null);expect((await GET(request())).status).toBe(401);
    m.session.mockResolvedValueOnce({ user: { id: 'worker', role: 'member' } });expect((await GET(request())).status).toBe(403);expect(m.rpc).not.toHaveBeenCalled();
    m.session.mockResolvedValueOnce({ user: { id: 'owner', role: 'owner' } });m.rpc.mockResolvedValueOnce({ data: { status: 'healthy' } });const response = await GET(request());expect(response.status).toBe(200);expect(response.headers.get('Cache-Control')).toBe('no-store');expect(m.rpc).toHaveBeenCalledWith('veo_owner_storage_health', { p_actor: 'owner' });
});
it('does not report a healthy disk when the database is unavailable', async () => {
    m.session.mockResolvedValue({ user: { id: 'owner', role: 'owner' } });m.rpc.mockResolvedValueOnce({ error: { code: 'PGRST002' } });expect((await GET(request())).status).toBe(503);
});
it('reports receipt availability independently of the bulk budget, using the upload guard', async () => {
    m.session.mockResolvedValue({ user: { id: 'owner', role: 'owner' } });
    const state = { status: 'critical', database_bytes: 470000000, optional_work_paused: true,
        metrics_fresh: true, disk_size_bytes: 2077073408, disk_available_bytes: 1262624768 };
    m.rpc.mockResolvedValueOnce({ data: state });
    expect(await (await GET(request())).json()).toMatchObject({ optional_work_paused: true, receipt_uploads_available: true });
    m.rpc.mockResolvedValueOnce({ data: { ...state, disk_available_bytes: 200000000 } });
    expect(await (await GET(request())).json()).toMatchObject({ receipt_uploads_available: false, receipt_uploads_reason: 'disk_full' });
});
