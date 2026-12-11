import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({ metrics: vi.fn(), rpc: vi.fn() }));
vi.mock('@/lib/veo-storage-health', () => ({ readStorageMetrics: m.metrics }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => ({ rpc: m.rpc }) }));
import { GET } from './route';
const request = (auth = true) => new NextRequest('https://veo.test/api/cron/database-health', { headers: auth ? { Authorization: 'Bearer test' } : {} });
beforeEach(() => {
    vi.resetAllMocks();vi.stubEnv('CRON_SECRET', 'test');vi.stubEnv('VEO_WORKSPACE_ENABLED', 'true');
    m.metrics.mockResolvedValue({ available: true });
    m.rpc.mockImplementation(async name => ({ data: name === 'veo_maintenance_phase_status' ? { healthy: true, phases: [] }
        : { status: 'healthy', maintenance_healthy: true, resource_metrics_fresh: true, resource_pressure: false } }));
});
afterEach(() => { vi.unstubAllEnvs();vi.restoreAllMocks(); });
it('authenticates before probing metrics or writing the bounded checkpoint', async () => {
    expect((await GET(request(false))).status).toBe(401);expect(m.metrics).not.toHaveBeenCalled();expect(m.rpc).not.toHaveBeenCalled();
});
it('keeps monitoring successful while separately reporting critical storage or overdue upkeep', async () => {
    expect((await GET(request())).status).toBe(200);
    for (const state of [{status:'critical',maintenance_healthy:true},{status:'healthy',maintenance_healthy:false}]) {
        m.rpc.mockResolvedValueOnce({data:{...state,resource_metrics_fresh:true,resource_pressure:false}});
        const response=await GET(request());expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({...state,ok:true,healthy:false});
    }
});
it('records failed monitoring and makes checkpoint failures visible', async () => {
    m.metrics.mockRejectedValueOnce(Error('offline'));m.rpc.mockResolvedValueOnce({ data: { status: 'unknown' } });expect((await GET(request())).status).toBe(503);
    expect(m.rpc).toHaveBeenCalledWith('veo_record_storage_metrics', { p_metrics: { available: false } });
    m.rpc.mockResolvedValueOnce({ error: { message: 'offline' } });expect((await GET(request())).status).toBe(503);
});
it('reports pressure or missing resource measurements despite healthy disk space', async () => {
    for (const resource of [{ resource_metrics_fresh: true, resource_pressure: true }, { resource_metrics_fresh: false, resource_pressure: false }, {}]) {
        m.rpc.mockResolvedValueOnce({ data: { status: 'healthy', maintenance_healthy: true, ...resource } });
        const response=await GET(request());expect(response.status).toBe(resource.resource_metrics_fresh===true?200:503);
        expect(await response.json()).toMatchObject({healthy:false});
    }
});
it('keeps phase failures and unavailable phase monitoring unhealthy even with healthy host metrics', async () => {
    vi.spyOn(console,'warn').mockImplementation(() => {});
    for (const result of [{ data: { healthy: true, phases: [] } }, { data: { healthy: false, phases: [] } }, { error: { code: '57014' } }]) {
        m.rpc.mockResolvedValueOnce({ data: { status: 'healthy', maintenance_healthy: true, resource_metrics_fresh: true, resource_pressure: false } }).mockResolvedValueOnce({error:{code:'PGRST202'}}).mockResolvedValueOnce(result);
        const response = await GET(request());
        const expectedHealthy = result.data?.healthy === true;
        expect(response.status).toBe(200);
        const body = await response.json();expect(body.maintenance_phases_healthy).toBe(expectedHealthy);expect(body.healthy).toBe(expectedHealthy);expect(body.ok).toBe(true);
    }
});
it('returns phase health and queue hints in two database calls including the metrics checkpoint', async () => {
    m.rpc.mockResolvedValueOnce({data:{status:'healthy',maintenance_healthy:true,resource_metrics_fresh:true,resource_pressure:false}})
        .mockResolvedValueOnce({data:{phases:{healthy:true,phases:[]},work:{version:1,ready:{'/api/cron/workspace-events':false}}}});
    const response=await GET(request());
    expect(await response.json()).toMatchObject({ok:true,healthy:true,scheduler_work:{ready:{'/api/cron/workspace-events':false}}});
    expect(m.rpc.mock.calls.map(call=>call[0])).toEqual(['veo_record_storage_metrics','veo_scheduler_health_snapshot']);
});
