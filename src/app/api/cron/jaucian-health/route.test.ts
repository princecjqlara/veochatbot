import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET } from './route';

const m = vi.hoisted(() => ({ tenant: vi.fn(), read: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: m.tenant }) }) })
}) }));
vi.mock('@/lib/veo-jaucian', () => ({ jaucianRead: m.read }));
const request = (authorization = 'Bearer fixture') => new NextRequest(
    'https://test.invalid/api/cron/jaucian-health?tenant_id=other', { headers: { authorization } });
beforeEach(() => {
    vi.stubEnv('CRON_SECRET', 'fixture');
    vi.stubEnv('VEO_WORKSPACE_ENABLED', 'true');
    m.tenant.mockResolvedValue({ data: { id: 'configured', launch_at: '2026-01-01' } });
});
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); });
it('requires operator authorization and a launched workspace', async () => {
    expect((await GET(request(''))).status).toBe(401);
    expect(m.tenant).not.toHaveBeenCalled();
    m.tenant.mockResolvedValue({ data: { id: 'configured' } });
    expect((await GET(request())).status).toBe(503);
    expect(m.read).not.toHaveBeenCalled();
});
it('reports only aggregate results and separates working directories from paused delivery', async () => {
    m.read.mockResolvedValue({ read_only: true, delivery_paused: true, groups: [{ name: 'private' }],
        veo_connection: { ok: true, teams: 4, unmapped_workers: 2, unmapped_teams: 0 } });
    const r = await GET(request());
    expect(m.read).toHaveBeenCalledWith('configured', {}, expect.any(AbortSignal));
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toContain('no-store');
    expect(await r.json()).toEqual({ ok: true, stage: 'connected', delivery_paused: true,
        groups: 1, teams: 4, unmapped_teams: 0, unmapped_workers: 2 });
});
it('separates reverse failures from upstream errors without forwarding error details', async () => {
    m.read.mockResolvedValueOnce({ read_only: true, groups: [], veo_connection: { ok: false, error: 'private' } })
        .mockRejectedValueOnce(Error('private'));
    for (const stage of ['reverse_directory', 'jaucian']) {
        const r = await GET(request());
        expect(r.status).toBe(503);
        const body = await r.json();
        expect(body).toMatchObject({ ok: false, stage });
        expect(JSON.stringify(body)).not.toContain('private');
    }
});
