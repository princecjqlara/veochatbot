import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({ session: vi.fn(), scope: vi.fn(), rpc: vi.fn() }));
vi.mock('@/lib/get-session', () => ({ getSessionFromRequest: m.session }));
vi.mock('@/lib/veo-workspace', async original => ({ ...await original<any>(), workspaceScope: m.scope }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => ({ rpc: m.rpc }) }));
import { GET, POST } from './route';
const actor = '00000000-0000-4000-8000-000000000001', worker = '00000000-0000-4000-8000-000000000002';
const body = { worker_id: worker, date: '2026-11-27', quota: 4, percent: 45, reason: 'Daily workload adjustment', expected_version: 0, request_id: actor };
const request = (b: any = body, origin = 'https://veo.test') => new NextRequest('https://veo.test/api/workspace/daily-settings', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
beforeEach(() => { vi.resetAllMocks(); m.session.mockResolvedValue({ user: { id: actor } }); m.scope.mockResolvedValue({ user_id: actor, role: 'manager', launch_at: '2026-11-09' }); m.rpc.mockResolvedValue({ data: { version: 1 } }); });
it('requires a signed-in active supervisor and same-origin saves', async () => {
    expect((await POST(request(body, 'https://other.test'))).status).toBe(403);
    m.session.mockResolvedValue(null); expect((await POST(request())).status).toBe(401);
    m.session.mockResolvedValue({ user: { id: actor } }); m.scope.mockResolvedValue({ user_id: actor, role: 'member', launch_at: '2026-11-09' });
    expect((await POST(request())).status).toBe(403); expect((await GET(new NextRequest('https://veo.test/api/workspace/daily-settings?worker_id=' + worker + '&date=2026-11-27'))).status).toBe(403);
    expect(m.rpc).not.toHaveBeenCalled();
});
it.each(['owner', 'manager', 'team_leader'])('binds %s saves to the session actor and forwards explicit zero values', async role => {
    m.scope.mockResolvedValue({ user_id: actor, role, launch_at: '2026-11-09' });
    expect((await POST(request({ ...body, quota: 0, percent: 0, actor_id: worker }))).status).toBe(200);
    expect(m.rpc).toHaveBeenCalledWith('veo_save_daily_settings', { p_actor: actor, p_worker: worker, p_day: body.date, p_quota: 0, p_percent: 0, p_reason: body.reason, p_expected: 0, p_request: actor });
});
it('accepts explicit nulls to restore normal rules', async () => {
    expect((await POST(request({ ...body, quota: null, percent: null }))).status).toBe(200);
    expect(m.rpc.mock.calls[0][1]).toMatchObject({ p_quota: null, p_percent: null });
});
it('rejects impossible dates, omitted settings, decimals, invalid limits and missing concurrency controls', async () => {
    for (const change of [{ date: '2026-02-30' }, { date: 'not-a-date' }, { quota: undefined }, { percent: undefined }, { quota: -1 }, { quota: 10001 }, { percent: -1 }, { percent: 101 }, { percent: 40.5 }, { quota: 2.5 }, { reason: '  ' }, { expected_version: -1 }, { request_id: 'invalid' }]) expect((await POST(request({ ...body, ...change }))).status).toBe(400);
    expect(m.rpc).not.toHaveBeenCalled();
});
it('maps branch denial and conflicting edits to actionable HTTP errors', async () => {
    m.rpc.mockResolvedValue({ error: { code: '42501', message: 'Choose an employee in your supervised branch' } }); expect((await POST(request())).status).toBe(403);
    m.rpc.mockResolvedValue({ error: { code: '23505', message: 'Daily settings changed. Reload before saving' } }); expect((await POST(request())).status).toBe(409);
});
it('reads only the selected employee and date without cacheable payroll data', async () => {
    const r = await GET(new NextRequest('https://veo.test/api/workspace/daily-settings?worker_id=' + worker + '&date=2026-11-27'));
    expect(r.status).toBe(200); expect(r.headers.get('cache-control')).toBe('no-store');
    expect(m.rpc).toHaveBeenCalledWith('veo_daily_settings_context', { p_actor: actor, p_worker: worker, p_day: body.date });
});
