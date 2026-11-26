import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createSupabaseAvailabilityGate } from '@/lib/supabase-availability';
const m = vi.hoisted(() => ({ session: vi.fn(), scope: vi.fn(), client: null as any }));
vi.mock('@/lib/get-session', () => ({ getSessionFromRequest: m.session }));
vi.mock('@/lib/veo-workspace', () => ({ workspaceScope: m.scope, philippineDate: () => '2026-11-06', uuid: () => true }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => m.client }));
vi.mock('@/lib/veo-calendar-analytics', () => ({ buildVeoCalendar: () => ({ days: [], selected: { cohort: {} } }) }));
beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-06T02:00:00Z')); });
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
it('finishes the calendar recovery probe before starting salary or selected-day reads', async () => {
    m.session.mockResolvedValue({ user: { id: 'owner' } });
    m.scope.mockResolvedValue({ tenant_id: 'tenant', user_id: 'owner', role: 'owner', launch_at: '2026-11-05', page_ids: ['p1'], worker_ids: [] });
    const upstream = vi.fn(async (input: RequestInfo | URL) => {
        const name = String(input).split('/').at(-1);
        if (name === 'prior-outage') return Response.json({ code: 'PGRST002' }, { status: 503 });
        await new Promise(resolve => setTimeout(resolve, 10));
        if (name === 'veo_salary_report') return Response.json({ days: [] });
        if (name === 'veo_calendar_day_details') return Response.json({ selected_clients: [], peer_lag_hours: [] });
        return Response.json({ as_of: '2026-11-06T02:00:00Z', pages: [{ id: 'p1' }], leads: [], selected_clients: [], orders: [], created_orders: [], cash: [], spend: [], messages: [], message_coverage: [], page_plans: [], team_plans: [], employees: [], peer_lag_hours: [] });
    });
    const fetcher = createSupabaseAvailabilityGate(upstream, 2, ['veo_scope', 'veo_calendar_inputs', 'veo_calendar_day_details', 'veo_salary_report']);
    m.client = { rpc(name: string, args: any) {
        const run = async (signal?: AbortSignal) => {
            const response = await fetcher('https://database.example/rest/v1/rpc/' + name, { method: 'POST', body: JSON.stringify(args), signal });
            return { [response.ok ? 'data' : 'error']: await response.json() };
        };
        return { abortSignal: run, then: (resolve: any, reject: any) => run().then(resolve, reject) };
    } };
    await fetcher('https://database.example/rest/v1/rpc/prior-outage', { method: 'POST' });
    await vi.advanceTimersByTimeAsync(2000);
    const { GET } = await import('./route');
    const pending = GET(new NextRequest('https://veo.test/api/workspace/calendar?month=2026-11&day=2026-11-06'));
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).status).toBe(200);
    expect(upstream.mock.calls.slice(1).map(([input]) => String(input).split('/').at(-1)))
        .toEqual(['veo_calendar_inputs', 'veo_salary_report', 'veo_calendar_day_details']);
});
