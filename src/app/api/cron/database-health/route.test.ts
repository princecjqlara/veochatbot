import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({ metrics: vi.fn(), rpc: vi.fn(), owner: vi.fn() }));
vi.mock('@/lib/veo-owner-capacity.mjs', () => ({ readOwnerCapacity: m.owner }));
vi.mock('@/lib/veo-storage-health', () => ({ readStorageMetrics: m.metrics }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => ({ rpc: m.rpc }) }));
import { GET } from './route';
const request = (auth = true) => new NextRequest('https://veo.test/api/cron/database-health', { headers: auth ? { Authorization: 'Bearer test' } : {} });
const health = { status: 'healthy', maintenance_healthy: true, resource_metrics_fresh: true, resource_pressure: false };
const snapshot = { phases: { healthy: true, phases: [] }, work: { version: 1, ready: { '/api/cron/workspace-events': false } } };
beforeEach(() => {
    vi.resetAllMocks();vi.stubEnv('CRON_SECRET', 'test');vi.stubEnv('VEO_WORKSPACE_ENABLED', 'true');
    m.metrics.mockResolvedValue({ available: true });
    vi.stubEnv('VEO_SHARD_02_READS',undefined);
    vi.stubEnv('VEO_LOCAL_BACKEND',undefined);
    m.rpc.mockResolvedValue({ data: { health, snapshot } });
});
afterEach(() => { vi.unstubAllEnvs();vi.restoreAllMocks(); });
it('authenticates before probing metrics or writing the bounded checkpoint', async () => {
    expect((await GET(request(false))).status).toBe(401);expect(m.metrics).not.toHaveBeenCalled();expect(m.rpc).not.toHaveBeenCalled();
});
it('keeps monitoring successful while separately reporting critical storage or overdue upkeep', async () => {
    expect((await GET(request())).status).toBe(200);
    for (const state of [{status:'critical',maintenance_healthy:true},{status:'healthy',maintenance_healthy:false}]) {
        m.rpc.mockResolvedValueOnce({ data: { health: { ...health, ...state }, snapshot } });
        const response=await GET(request());expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({...state,ok:true,healthy:false});
    }
});
it('records failed monitoring and makes checkpoint failures visible', async () => {
    m.metrics.mockRejectedValueOnce(Error('offline'));m.rpc.mockResolvedValueOnce({ data: { health: { status: 'unknown' }, snapshot } });expect((await GET(request())).status).toBe(503);
    expect(m.rpc).toHaveBeenCalledWith('veo_record_scheduler_health', { p_metrics: { available: false } });
    m.rpc.mockResolvedValueOnce({ error: { message: 'offline' } });expect((await GET(request())).status).toBe(503);
});
it('reports pressure or missing resource measurements despite healthy disk space', async () => {
    for (const resource of [{ resource_metrics_fresh: true, resource_pressure: true }, { resource_metrics_fresh: false, resource_pressure: false }, {}]) {
        m.rpc.mockResolvedValueOnce({ data: { health: { status: 'healthy', maintenance_healthy: true, ...resource }, snapshot } });
        const response=await GET(request());expect(response.status).toBe(resource.resource_metrics_fresh===true?200:503);
        expect(await response.json()).toMatchObject({healthy:false});
    }
});
it('keeps phase failures and unavailable phase monitoring unhealthy even with healthy host metrics', async () => {
    vi.spyOn(console,'warn').mockImplementation(() => {});
    for (const result of [{ data: { healthy: true, phases: [] } }, { data: { healthy: false, phases: [] } }, { error: { code: '57014' } }]) {
        m.rpc.mockResolvedValueOnce({ data: { health, snapshot: null } }).mockResolvedValueOnce(result);
        const response = await GET(request());
        const expectedHealthy = result.data?.healthy === true;
        expect(response.status).toBe(200);
        const body = await response.json();expect(body.maintenance_phases_healthy).toBe(expectedHealthy);expect(body.healthy).toBe(expectedHealthy);expect(body.ok).toBe(true);
    }
});
it('returns phase health and queue hints in a single checkpoint call', async () => {
    expect(await (await GET(request())).json()).toMatchObject({ok:true,healthy:true,scheduler_work:{ready:{'/api/cron/workspace-events':false}}});
    expect(m.rpc.mock.calls.map(call=>call[0])).toEqual(['veo_record_scheduler_health']);
});
it('does not replay a checkpoint when its outcome is uncertain', async () => {
    m.rpc.mockResolvedValueOnce({error:{code:'57014'}});
    expect((await GET(request())).status).toBe(503);
    expect(m.rpc).toHaveBeenCalledTimes(1);
});
it('falls back on older databases only when the new function is absent', async () => {
    m.rpc.mockResolvedValueOnce({error:{code:'PGRST202'}});
    m.rpc.mockResolvedValueOnce({data:{status:'healthy',maintenance_healthy:true,resource_metrics_fresh:true,resource_pressure:false}})
        .mockResolvedValueOnce({data:{phases:{healthy:true,phases:[]},work:{version:1,ready:{'/api/cron/workspace-events':false}}}});
    const response=await GET(request());
    expect(await response.json()).toMatchObject({ok:true,healthy:true,scheduler_work:{ready:{'/api/cron/workspace-events':false}}});
    expect(m.rpc.mock.calls.map(call=>call[0])).toEqual(['veo_record_scheduler_health','veo_record_storage_metrics','veo_scheduler_health_snapshot']);
});

it('suppresses only optional jobs during fresh pressure and restores them on recovery',async()=>{
    vi.stubEnv('VEO_CHATBOT_ENABLED','true');
    const ready={'/api/cron/receipt-photos':true,'/api/cron/workspace-events':true,'/api/cron/incentives':true};
    for (const pressure of [true,false]) {
        m.rpc.mockResolvedValueOnce({data:{health:{...health,optional_work_paused:pressure},snapshot:{...snapshot,work:{version:1,ready}}}});
        const result=(await (await GET(request())).json()).scheduler_work.ready;
        expect(result).toMatchObject({...ready,'/api/cron/chatbot':!pressure});
        for(const name of ['contact-profiles','messaging-auto-tag'])expect(result['/api/cron/'+name]).toBe(pressure?false:undefined);
    }
});

it('schedules recovery when only routed work is due and avoids polling empty queues', async () => {
    vi.stubEnv('VEO_CONVERSATION_ROUTING','true');
    for (const due of [true,false,undefined]) {
        m.rpc.mockResolvedValueOnce({data:{health,snapshot:{...snapshot,routed_due:due}}});
        const response=await GET(request());
        expect((await response.json()).scheduler_work.ready['/api/cron/workspace-events']).toBe(due!==false);
    }
    expect(m.rpc).toHaveBeenCalledTimes(3);
});
it('saves the primary checkpoint when the history measurement fails',async()=>{
    vi.stubEnv('VEO_SHARD_02_READS','true');
    m.owner.mockRejectedValueOnce(Error('offline'));
    const response=await GET(request());
    expect(response.status).toBe(503);
    expect(m.rpc).toHaveBeenCalledWith('veo_record_scheduler_health',{p_metrics:{available:true,history_owner:{available:false}}});
    expect(await response.json()).toMatchObject({ok:false,healthy:false});
});
it('reports growth risk without declaring a monitoring failure or stopping receipts',async()=>{
    vi.stubEnv('VEO_SHARD_02_READS','true');
    m.owner.mockResolvedValue({available:true});
    const work={version:1,ready:{'/api/cron/receipt-photos':true}};
    m.rpc.mockResolvedValue({data:{health:{...health,growth:{owner_fresh:true,pause_imports:true}},snapshot:{...snapshot,work}}});
    const response=await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ok:true,healthy:false,scheduler_work:{ready:{
        '/api/cron/contact-profiles':false,'/api/cron/receipt-photos':true}}});
});
