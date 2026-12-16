import { beforeEach,afterEach,expect,it,vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks=vi.hoisted(()=>({db:vi.fn(),worker:vi.fn(),rpc:vi.fn(),metrics:vi.fn()}));
vi.mock('@/lib/veo-storage-health',()=>({readStorageMetrics:mocks.metrics}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:mocks.db}));
vi.mock('@/lib/veo-event-archive-worker.mjs',()=>({runEventArchive:mocks.worker}));
import { GET } from './route';
const request=(secret='secret')=>new NextRequest('https://veo.test/api/cron/event-archives',{headers:{authorization:'Bearer '+secret}});
const healthy={metrics_fresh:true,resource_metrics_fresh:true,resource_pressure:false,optional_work_paused:false,database_bytes:300000000};
beforeEach(()=>{
 mocks.rpc.mockReset().mockImplementation(async name=>({data:name==='veo_event_archive_readiness'?{ready:true}:healthy}));
 vi.stubEnv('VEO_AUTOMATIC_EVENT_ARCHIVE',undefined);
 vi.stubEnv('VEO_HISTORY_TRANSFERS_ENABLED','true');vi.clearAllMocks();vi.stubEnv('CRON_SECRET','secret');vi.stubEnv('VEO_WORKSPACE_ENABLED','true');vi.stubEnv('VEO_EVENT_ARCHIVE_ENABLED','true');mocks.db.mockReturnValue({rpc:mocks.rpc});});
afterEach(()=>{vi.unstubAllEnvs();});
it('rejects unauthenticated execution before opening a database connection',async()=>{
 expect((await GET(request('wrong'))).status).toBe(401);expect(mocks.db).not.toHaveBeenCalled();expect(mocks.worker).not.toHaveBeenCalled();
});
it('returns immediately without storage or database work when disabled',async()=>{
 vi.stubEnv('VEO_EVENT_ARCHIVE_ENABLED','false');expect(await(await GET(request())).json()).toEqual({skipped:'disabled'});expect(mocks.db).not.toHaveBeenCalled();
});
it('bounds each hourly run and emits only aggregate progress',async()=>{
 mocks.worker.mockResolvedValue({archived_rows:250,batches:1,deferred:false});
 const result=await GET(request());expect(result.status).toBe(200);expect(result.headers.get('cache-control')).toBe('no-store');
 expect(mocks.worker).toHaveBeenCalledWith({rpc:mocks.rpc}, {enabled:true,maxBatches:4,maxMs:20000,gzipLevel:3});
 expect(mocks.db.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
});
it('backs off an unavailable or rate-limited host without acknowledging data movement',async()=>{
 mocks.worker.mockRejectedValue(Object.assign(new Error('unavailable'),{status:429}));const result=await GET(request());
 expect(result.status).toBe(503);expect(result.headers.get('retry-after')).toBe('3600');expect((await result.json()).retryable).toBe(true);
});
it('acknowledges an expected capacity deferral and advertises the hourly cooldown',async()=>{
 mocks.worker.mockResolvedValue({archived_rows:0,batches:0,deferred:true});const result=await GET(request());
 expect(result.status).toBe(200);expect(result.headers.get('retry-after')).toBe('3600');expect((await result.json()).deferred).toBe(true);
 expect(mocks.worker).toHaveBeenCalledTimes(1);
});

it('requires fresh server opt-in even if the prior archive control is enabled', async () => {
    vi.stubEnv('VEO_HISTORY_TRANSFERS_ENABLED', undefined);
    expect(await (await GET(request())).json()).toEqual({skipped:'disabled'});
    expect(mocks.worker).not.toHaveBeenCalled();
});
it.each([1,2,3,4])('respects a reservation of %i archive batches',async max_batches=>{
    mocks.rpc.mockResolvedValueOnce({data:{ready:true,max_batches}});
    mocks.worker.mockResolvedValue({archived_rows:1,batches:1,deferred:false});
    expect((await GET(request())).status).toBe(200);
    expect(mocks.worker).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({maxBatches:max_batches}));
});
it.each([null,0,1.5,5,'1'])('defers invalid batch limits (%s)',async max_batches=>{
    mocks.rpc.mockResolvedValueOnce({data:{ready:true,max_batches}});
    expect(await(await GET(request())).json()).toMatchObject({skipped:'capacity'});
    expect(mocks.worker).not.toHaveBeenCalled();
});

it.each(['reporting','daily_limit','storage','export'])('defers before any uploads on %s',async reason=>{
 mocks.rpc.mockResolvedValueOnce({data:{ready:false,reason}});
 expect(await (await GET(request())).json()).toMatchObject({skipped:reason,deferred:true,archived_rows:0});
 expect(mocks.worker).not.toHaveBeenCalled();
 expect(mocks.rpc).toHaveBeenCalledTimes(1);
});
it('fails closed on an older deployment that lacks the readiness function',async()=>{
 mocks.rpc.mockResolvedValueOnce({error:{code:'PGRST202'}});
 expect((await GET(request())).status).toBe(503);
 expect(mocks.worker).not.toHaveBeenCalled();
});
it.each([{optional_work_paused:true},{database_bytes:400000000},{resource_pressure:true},{}])('holds on pressure or missing capacity',async health=>{
 mocks.rpc.mockResolvedValueOnce({data:{ready:true}}).mockResolvedValueOnce({data:Object.keys(health).length?{...healthy,...health}:{}});
 mocks.metrics.mockResolvedValue({available:false});
 mocks.rpc.mockResolvedValueOnce({data:{metrics_fresh:false}});
 expect(await(await GET(request())).json()).toMatchObject({skipped:'capacity'});
 expect(mocks.worker).not.toHaveBeenCalled();
});
it('refreshes stale host metrics before scheduled work and respects an emergency stop',async()=>{
 vi.stubEnv('VEO_AUTOMATIC_EVENT_ARCHIVE','true');
 vi.stubEnv('VEO_HISTORY_TRANSFERS_ENABLED',undefined);vi.stubEnv('VEO_EVENT_ARCHIVE_ENABLED',undefined);
 mocks.metrics.mockResolvedValue({available:true});
 mocks.rpc.mockResolvedValueOnce({data:{ready:true}}).mockResolvedValueOnce({data:{metrics_fresh:false}});
 mocks.worker.mockResolvedValue({archived_rows:30,batches:1,deferred:false});
 expect((await GET(request())).status).toBe(200);
 expect(mocks.rpc).toHaveBeenCalledWith('veo_record_storage_metrics',{p_metrics:{available:true}});
 vi.stubEnv('VEO_HISTORY_TRANSFERS_ENABLED','false');
 expect(await(await GET(request())).json()).toEqual({skipped:'disabled'});
 expect(mocks.worker).toHaveBeenCalledOnce();
});
