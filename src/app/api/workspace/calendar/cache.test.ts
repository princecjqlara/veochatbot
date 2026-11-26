import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({ session: vi.fn(), scope: vi.fn(), rpc: vi.fn(), load: vi.fn(), details: vi.fn(), build: vi.fn() }));
vi.mock('@/lib/get-session', () => ({ getSessionFromRequest: m.session }));
vi.mock('@/lib/veo-workspace', () => ({ workspaceScope: m.scope, philippineDate: () => '2026-11-06', uuid: () => true }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => ({ rpc: m.rpc }) }));
vi.mock('@/lib/veo-calendar-loader', () => ({ loadVeoCalendarInputs: m.load, loadVeoCalendarDetails: m.details }));
vi.mock('@/lib/veo-calendar-analytics', () => ({ buildVeoCalendar: m.build }));
let GET: typeof import('./route')['GET'];
const request = (query = '') => GET(new NextRequest('https://veo.test/api/workspace/calendar?month=2026-11&day=2026-11-06' + query));
beforeEach(async () => {
    vi.resetModules(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-06T02:00:00Z'));
    m.session.mockResolvedValue({ user: { id: 'owner' } });
    m.scope.mockResolvedValue({ tenant_id: 'tenant', user_id: 'owner', role: 'owner', launch_at: '2026-11-05', page_ids: ['p1'], worker_ids: ['worker'] });
    m.rpc.mockResolvedValue({ data: { days: [] } }); m.load.mockResolvedValue({ as_of: '2026-11-06T02:00:00Z' });
    m.details.mockResolvedValue({ selected_clients: [], peer_lag_hours: [] }); m.build.mockReturnValue({ days: [], selected: { cohort: {} } });
    ({ GET } = await import('./route'));
});
afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); });
it('reuses month and selected-day reads for one hour while checking access on every request', async () => {
    expect((await request()).status).toBe(200);
    await vi.advanceTimersByTimeAsync(59 * 60 * 1000 + 30000);
    expect((await request()).status).toBe(200);
    expect(m.load).toHaveBeenCalledOnce(); expect(m.details).toHaveBeenCalledOnce(); expect(m.rpc).toHaveBeenCalledOnce();
    expect(m.scope).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30000); await request();
    expect(m.load).toHaveBeenCalledTimes(2); expect(m.details).toHaveBeenCalledTimes(2);
});
it('loads only selected-day details when changing dates and permits an explicit manual refresh', async () => {
    await request();
    await GET(new NextRequest('https://veo.test/api/workspace/calendar?month=2026-11&day=2026-11-05'));
    expect(m.load).toHaveBeenCalledOnce(); expect(m.details).toHaveBeenCalledTimes(2);
    await request('&refresh=1');
    expect(m.load).toHaveBeenCalledTimes(2); expect(m.details).toHaveBeenCalledTimes(3);
});
it('does not serve a cached report after Page access or branch membership changes', async () => {
    await request();
    m.scope.mockResolvedValue({ tenant_id: 'tenant', user_id: 'owner', role: 'owner', launch_at: '2026-11-05', page_ids: ['p2'], worker_ids: ['other'] });
    await request(); expect(m.load).toHaveBeenCalledTimes(2);
    m.scope.mockResolvedValue({ role: 'member', page_ids: ['p2'], launch_at: '2026-11-05' });
    expect((await request()).status).toBe(403); expect(m.load).toHaveBeenCalledTimes(2);
});
