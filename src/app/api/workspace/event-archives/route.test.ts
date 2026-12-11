import { beforeEach,expect,it,vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks=vi.hoisted(()=>({session:vi.fn(),scope:vi.fn(),db:vi.fn(),read:vi.fn()}));
vi.mock('@/lib/get-session',()=>({getSessionFromRequest:mocks.session}));
vi.mock('@/lib/veo-workspace',()=>({workspaceScope:mocks.scope}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:mocks.db}));
vi.mock('@/lib/veo-event-archive-worker.mjs',()=>({readEventArchiveRecord:mocks.read}));
import { GET } from './route';
const page='00000000-0000-4000-8000-000000000001';
const request=()=>new NextRequest('https://veo.test/api/workspace/event-archives?'+new URLSearchParams({page_id:page,event_key:'exact:key'}));
beforeEach(()=>{vi.clearAllMocks();mocks.session.mockResolvedValue({user:{id:'owner'}});mocks.scope.mockResolvedValue({role:'owner'});mocks.db.mockReturnValue({});});
it('requires a signed-in owner before any archive download',async()=>{
 mocks.session.mockResolvedValue(null);expect((await GET(request())).status).toBe(401);
 mocks.session.mockResolvedValue({user:{id:'member'}});mocks.scope.mockResolvedValue({role:'member'});expect((await GET(request())).status).toBe(403);
 expect(mocks.read).not.toHaveBeenCalled();
});
it('returns the original validated record without exposing a chunk or signed URL',async()=>{
 mocks.read.mockResolvedValue('{"event_key":"exact:key","number":9007199254740993123}');
 const result=await GET(request());expect(await result.text()).toBe('{"record":{"event_key":"exact:key","number":9007199254740993123},"archived":true}');
 expect(result.headers.get('cache-control')).toBe('no-store');expect(mocks.read).toHaveBeenCalledWith({},'owner',page,'exact:key',{signal:expect.any(AbortSignal)});
});
it('does not turn revocation or missing archives into successful reads',async()=>{
 mocks.read.mockRejectedValue(Object.assign(new Error('revoked'),{code:'42501'}));expect((await GET(request())).status).toBe(403);
 mocks.read.mockResolvedValue(null);expect((await GET(request())).status).toBe(404);
});
