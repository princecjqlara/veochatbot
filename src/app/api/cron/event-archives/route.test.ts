import { beforeEach,afterEach,expect,it,vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks=vi.hoisted(()=>({db:vi.fn(),worker:vi.fn()}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:mocks.db}));
vi.mock('@/lib/veo-event-archive-worker.mjs',()=>({runEventArchive:mocks.worker}));
import { GET } from './route';
const request=(secret='secret')=>new NextRequest('https://veo.test/api/cron/event-archives',{headers:{authorization:'Bearer '+secret}});
beforeEach(()=>{vi.clearAllMocks();vi.stubEnv('CRON_SECRET','secret');vi.stubEnv('VEO_WORKSPACE_ENABLED','true');vi.stubEnv('VEO_EVENT_ARCHIVE_ENABLED','true');mocks.db.mockReturnValue({});});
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
 expect(mocks.worker).toHaveBeenCalledWith({}, {enabled:true,maxBatches:4,maxMs:20000});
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
