import { expect, it, vi } from 'vitest';
import { loadVeoCalendarInputs, loadVeoCalendarDetails } from '../veo-calendar-loader';
import { createSupabaseAvailabilityGate } from '../supabase-availability';
import { createClient } from '@supabase/supabase-js';
function slice(p: string, from: string, day: string) { return { as_of: '2026-11-06T00:00:00Z', scope: {}, pages: [{ id: p }], leads: [{ id: p + from }], selected_clients: [{ id: p + day, inquiry_at: day + 'T00:00:00+08:00' }], orders: [{ order_key: p + ':same' }], created_orders: [], cash: [{ contact_id: p, page_id: p, currency: 'PHP', source: 'workspace', paid_day: '2026-11-01', amount_minor: 20 }], spend: [], messages: [{ day: from, inbound: 1, answered: 1 }], page_plans: [], team_plans: [{ team_id: 'team', work_date: '2026-11-01' }], employees: [{ id: 'worker' }], message_coverage: [{ page_id: p }], peer_lag_hours: [24], missing_inquiry_dates: 4 }; }
it.each(['combined', 'page', 'details'])('recovers an SDK transport timeout with a lost error code: %s', async kind => {
    vi.useFakeTimers();
    try {
        let reads = 0;
        const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const name = new URL(String(input)).pathname.split('/').at(-1), args = JSON.parse(String(init?.body));
            if (name === 'veo_scope') return Response.json({ launch_at: '2026-11-01', page_ids: ['p1', 'p2'] });
            if (++reads === 1) throw Object.assign(new Error('Supabase request timed out'), { code: 'SUPABASE_REQUEST_TIMEOUT' });
            return Response.json(kind === 'details'
                ? { selected_day: '2026-11-06', selected_clients: [{ id: 'client', page_id: args.p_page }], peer_lag_hours: [] }
                : slice(args.p_page, args.p_from, args.p_from));
        });
        const db = createClient('https://database.example', 'test-service-key', {
            auth: { persistSession: false, autoRefreshToken: false },
            global: { fetch: createSupabaseAvailabilityGate(upstream, 2, ['veo_scope', 'veo_calendar_inputs', 'veo_calendar_day_details']) }
        });
        const pending = kind === 'details' ? loadVeoCalendarDetails(db, 'owner', ['p1'], '2026-11-06')
            : loadVeoCalendarInputs(db, 'owner', kind === 'combined' ? ['p1', 'p2'] : ['p1'], '2026-11-01', '2026-11-30', null, { allPages: kind === 'combined' });
        const checked = expect(pending).resolves.toMatchObject(kind === 'details'
            ? { selected_clients: [{ id: 'client', page_id: 'p1' }] }
            : { pages: kind === 'combined' ? [{ id: 'p1' }, { id: 'p2' }] : [{ id: 'p1' }] });
        await Promise.all([vi.advanceTimersByTimeAsync(3000), checked]);
        expect(upstream).toHaveBeenCalledTimes(kind === 'combined' ? 4 : 3);
        expect(String(upstream.mock.calls[1][0])).toContain('/veo_scope');
        expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
});
it.each(['SUPABASE_CAPACITY_BUSY', 'SUPABASE_CIRCUIT_OPEN', 'SUPABASE_RATE_LIMITED', 'PGRST002', '42501'])('does not retry an unavailable or denied calendar as a timeout: %s', async code => {
    const db = { rpc: vi.fn(async () => ({ error: { code, message: 'Unavailable' } })) };
    await expect(loadVeoCalendarInputs(db, 'owner', ['p1'], '2026-11-01', '2026-11-30', null)).rejects.toMatchObject({ status: code === '42501' ? 403 : 503 });
    expect(db.rpc).toHaveBeenCalledOnce();db.rpc.mockClear();
    await expect(loadVeoCalendarDetails(db, 'owner', ['p1'], '2026-11-06')).rejects.toMatchObject({ status: code === '42501' ? 403 : 503 });
    expect(db.rpc).toHaveBeenCalledOnce();
});
it.each([
    { allPages: false, permitted: ['p1', 'p2'], allowed: true },
    { allPages: false, permitted: ['p2'], allowed: false },
    { allPages: true, permitted: ['p1', 'p2'], allowed: false }
])('checks recovery scope without broadening a selected Page: $allPages / $permitted', async ({ allPages, permitted, allowed }) => {
    vi.useFakeTimers();
    try {
        let reads = 0;
        const db = { rpc: vi.fn(async (name: string, args: any) => name === 'veo_scope'
            ? { data: { launch_at: '2026-11-01', page_ids: permitted } }
            : ++reads === 1 ? { error: { code: '57014' } } : { data: slice(args.p_page, args.p_from, args.p_from) }) };
        const pending = loadVeoCalendarInputs(db, 'owner', ['p1'], '2026-11-01', '2026-11-30', null, { allPages });
        const checked = allowed ? expect(pending).resolves.toMatchObject({ pages: [{ id: 'p1' }] })
            : expect(pending).rejects.toMatchObject({ status: 403 });
        await vi.advanceTimersByTimeAsync(2200); await checked;
        expect(db.rpc).toHaveBeenCalledTimes(allowed ? 3 : 2);
        expect(db.rpc.mock.calls.filter(([name]) => name !== 'veo_scope').every(([, args]) => args.p_page === 'p1')).toBe(true);
    } finally { vi.useRealTimers(); }
});
it('recovers selected-day details for one Page without requiring that Page to be the entire authorized scope', async () => {
    vi.useFakeTimers();
    try {
        let reads = 0;
        const db = { rpc: vi.fn(async (name: string) => name === 'veo_scope'
            ? { data: { launch_at: '2026-11-01', page_ids: ['p1', 'p2'] } }
            : ++reads === 1 ? { error: { code: '57014' } }
                : { data: { selected_clients: [{ id: 'client', page_id: 'p1' }], peer_lag_hours: [] } }) };
        const pending = loadVeoCalendarDetails(db, 'owner', ['p1'], '2026-11-06', { allPages: false });
        const checked = expect(pending).resolves.toMatchObject({ selected_clients: [{ id: 'client', page_id: 'p1' }] });
        await vi.advanceTimersByTimeAsync(2200); await checked;
        expect(db.rpc).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
});
it('reads a large scope serially without first attempting an oversized combined report', async () => {
    let running = 0, max = 0;
    const db = { rpc: vi.fn(async (_name: string, args: any) => { max = Math.max(max, ++running); await new Promise(resolve => setTimeout(resolve, 1)); running--; return { data: slice(args.p_page, args.p_from, args.p_from) }; }) };
    const pages = ['p1', 'p2', 'p3', 'p4', 'p5'];
    const report = await loadVeoCalendarInputs(db, 'owner', pages, '2026-11-01', '2026-11-30', null, { allPages: true });
    expect(max).toBe(1); expect(report.pages).toHaveLength(5); expect(db.rpc).toHaveBeenCalledTimes(5);
    expect(db.rpc.mock.calls.every(([, args]) => pages.includes(args.p_page))).toBe(true);
});
it('recovers an individual Page timeout through the real guard without starting a retry burst', async () => {
    vi.useFakeTimers();
    try {
        let reads = 0;
        const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const name = String(input).split('/').at(-1), args = JSON.parse(String(init?.body));
            if (name === 'veo_scope') return Response.json({ launch_at: '2026-11-01', page_ids: ['p1'] });
            if (++reads === 1) return Response.json({ code: '57014' }, { status: 503 });
            return Response.json(slice(args.p_page, args.p_from, args.p_from));
        });
        const fetcher = createSupabaseAvailabilityGate(upstream);
        const db = { rpc: (name: string, args: any) => ({ abortSignal: async (signal: AbortSignal) => {
            const response = await fetcher('https://database.example/rest/v1/rpc/' + name, { method: 'POST', body: JSON.stringify(args), signal });
            return { [response.ok ? 'data' : 'error']: await response.json() };
        } }) };
        const pending = loadVeoCalendarInputs(db, 'owner', ['p1'], '2026-11-01', '2026-11-30', null);
        await vi.advanceTimersByTimeAsync(3000);
        expect((await pending).pages).toHaveLength(1); expect(upstream).toHaveBeenCalledTimes(3);
        expect(String(upstream.mock.calls[1][0])).toContain('/veo_scope');
    } finally { vi.useRealTimers(); }
});
it('merges all Pages with bounded requests, unique records and summed daily response counts', async () => {
    let running = 0, max = 0;
    const db = { rpc: vi.fn(async (_: string, args: any) => { max = Math.max(max, ++running); await new Promise(r => setTimeout(r, 2)); running--; return { data: slice(args.p_page, args.p_from, args.p_day) }; }) };
    const r = await loadVeoCalendarInputs(db, 'owner', ['p1', 'p2', 'p3', 'p4', 'p1'], '2026-11-01', '2026-11-06', '2026-11-05');
    expect(max).toBeLessThanOrEqual(2); expect(r.pages).toHaveLength(4); expect(r.leads).toHaveLength(4);
    expect(r.team_plans).toHaveLength(1); expect(r.employees).toHaveLength(1); expect(r.missing_inquiry_dates).toBe(16);
    expect(r.messages[0]).toMatchObject({ inbound: 4, answered: 4 }); expect(r.peer_lag_hours).toHaveLength(4);
});
it('reads a month without expensive day detail and reads a selected day separately', async () => {
    const db = { rpc: vi.fn(async (name: string, a: any) => ({ data: name === 'veo_calendar_day_details'
        ? { selected_clients: [{ id: a.p_page }], peer_lag_hours: [24] } : slice(a.p_page, a.p_from, a.p_from) })) };
    await loadVeoCalendarInputs(db, 'owner', ['one', 'two'], '2026-11-01', '2026-11-30', null);
    expect(db.rpc.mock.calls.slice(0, 2).every(c => c[1].p_day === null)).toBe(true);
    const details = await loadVeoCalendarDetails(db, 'owner', ['one', 'two'], '2026-11-05');
    expect(details.selected_clients).toHaveLength(2); expect(details.peer_lag_hours).toEqual([24, 24]);
});
it('bisects a timed-out date range and deduplicates financial facts while using only the chosen day’s cohort and reference sample', async () => {
    const db = { rpc: vi.fn(async (name: string, a: any) => name === 'veo_scope' ? { data: { launch_at: '2026-11-01', page_ids: ['page'] } }
        : a.p_from === '2026-11-01' && a.p_to === '2026-11-06' ? { error: { code: '57014' } } : { data: slice(a.p_page, a.p_from, a.p_day) }) };
    const r = await loadVeoCalendarInputs(db, 'owner', ['page'], '2026-11-01', '2026-11-06', '2026-11-05');
    expect(db.rpc).toHaveBeenCalledTimes(6); expect(r.completed_slices).toBe(2); expect(r.orders).toHaveLength(1); expect(r.cash).toHaveLength(1);
    expect(r.selected_clients).toHaveLength(1); expect(r.selected_clients[0].inquiry_at).toContain('2026-11-05');
    expect(r.missing_inquiry_dates).toBe(4); expect(r.peer_lag_hours).toHaveLength(1);
});
it('recovers a transient timeout on the original Page range before creating extra date slices', async () => {
    const db = { rpc: vi.fn().mockResolvedValueOnce({ error: { code: '57014' } }).mockImplementation(async (name: string, a: any) => name === 'veo_scope'
        ? { data: { launch_at: '2026-11-01', page_ids: ['page'] } } : { data: slice(a.p_page, a.p_from, a.p_day) }) };
    const r = await loadVeoCalendarInputs(db, 'owner', ['page'], '2026-11-01', '2026-11-06', '2026-11-05');
    expect(db.rpc).toHaveBeenCalledTimes(3); expect(r.completed_slices).toBe(1);
    expect(db.rpc.mock.calls[0][1]).toEqual(db.rpc.mock.calls[2][1]);
});
it('never returns partial totals after a Page failure or a one-day timeout', async () => {
    const db = { rpc: vi.fn(async (_: string, a: any) => a.p_page === 'bad' ? { error: { code: '42501' } } : { data: slice(a.p_page, a.p_from, a.p_day) }) };
    await expect(loadVeoCalendarInputs(db, 'owner', ['ok', 'bad'], '2026-11-01', '2026-11-02', '2026-11-01')).rejects.toMatchObject({ status: 403 });
    db.rpc.mockResolvedValue({ error: { code: '57014' } } as any);
    await expect(loadVeoCalendarInputs(db, 'owner', ['ok'], '2026-11-01', '2026-11-01', '2026-11-01')).rejects.toMatchObject({ status: 503 });
});
it('loads the complete authorized scope with one RPC when all Pages are explicitly requested', async () => {
    const data = { ...slice('p1', '2026-11-01', '2026-11-05'), pages: [{ id: 'p1' }, { id: 'p2' }] };
    const db = { rpc: vi.fn(async () => ({ data })) };
    const result = await loadVeoCalendarInputs(db, 'owner', ['p1', 'p2'], '2026-11-01', '2026-11-30', null, { allPages: true });
    expect(db.rpc).toHaveBeenCalledTimes(1); expect(db.rpc).toHaveBeenCalledWith('veo_calendar_inputs', expect.objectContaining({ p_page: null }));
    expect(result).toMatchObject({ completed_slices: 1, pages: data.pages, cash: data.cash, orders: data.orders });
});
it('retains a healthy combined report that finishes within the database query limit during recovery', async () => {
    vi.useFakeTimers();
    try {
        const data = { ...slice('p1', '2026-11-01', '2026-11-05'), pages: [{ id: 'p1' }, { id: 'p2' }] };
        const db = { rpc: vi.fn(() => new Promise(resolve => setTimeout(() => resolve({ data }), 8000))) };
        const result = loadVeoCalendarInputs(db, 'owner', ['p1', 'p2'], '2026-11-01', '2026-11-30', null, { allPages: true });
        await vi.advanceTimersByTimeAsync(8000);
        expect(await result).toMatchObject({ completed_slices: 1, pages: data.pages });
        expect(db.rpc).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
});
it('falls back to complete Page slices when the combined report exceeds its SQL size guard', async () => {
    let running = 0, max = 0;
    const db = { rpc: vi.fn(async (_: string, a: any) => {
        if (a.p_page === null) return { error: { code: 'P0001', message: 'Select one Page to complete this calendar' } };
        max = Math.max(max, ++running); await new Promise(r => setTimeout(r, 2)); running--; return { data: slice(a.p_page, a.p_from, a.p_from) };
    }) };
    const r = await loadVeoCalendarInputs(db, 'owner', ['p1', 'p2'], '2026-11-01', '2026-11-30', null, { allPages: true });
    expect(max).toBeLessThanOrEqual(2); expect(r.pages).toHaveLength(2); expect(r.cash).toHaveLength(2); expect(db.rpc).toHaveBeenCalledTimes(3);
});
it('does not broaden an explicit subset and rejects incomplete or unexpected Page coverage', async () => {
    const db = { rpc: vi.fn(async (_: string, a: any) => ({ data: slice(a.p_page || 'p1', a.p_from, a.p_from) })) };
    await loadVeoCalendarInputs(db, 'owner', ['p1', 'p2'], '2026-11-01', '2026-11-30', null);
    expect(db.rpc.mock.calls.every(c => c[1].p_page !== null)).toBe(true);
    db.rpc.mockClear();
    await expect(loadVeoCalendarInputs(db, 'owner', ['p1', 'p2'], '2026-11-01', '2026-11-30', null, { allPages: true })).rejects.toMatchObject({ status: 503 });
    expect(db.rpc).toHaveBeenCalledTimes(1);
});
it.each(['42501', 'SUPABASE_CIRCUIT_OPEN'])('does not multiply failed reads for %s', async code => {
    const db = { rpc: vi.fn(async () => ({ error: { code } })) };
    await expect(loadVeoCalendarInputs(db, 'owner', ['p1', 'p2'], '2026-11-01', '2026-11-30', null, { allPages: true })).rejects.toMatchObject({ status: code === '42501' ? 403 : 503 });
    expect(db.rpc).toHaveBeenCalledTimes(1);
});
it('uses one day-detail read and rejects clients outside the current Page scope', async () => {
    const data = { selected_day: '2026-11-05', selected_clients: [{ id: 'client', page_id: 'p1' }], peer_lag_hours: [24] };
    const db = { rpc: vi.fn(async () => ({ data })) };
    expect(await loadVeoCalendarDetails(db, 'owner', ['p1', 'p2'], '2026-11-05', { allPages: true })).toEqual(data);
    expect(db.rpc).toHaveBeenCalledTimes(1);
    data.selected_clients[0].page_id = 'foreign';
    await expect(loadVeoCalendarDetails(db, 'owner', ['p1', 'p2'], '2026-11-05', { allPages: true })).rejects.toMatchObject({ status: 503 });
});
it('rejects missing monetary sources instead of presenting them as zero', async () => {
    const data: any = { ...slice('p1', '2026-11-01', '2026-11-05'), pages: [{ id: 'p1' }, { id: 'p2' }] }; delete data.cash;
    const db = { rpc: vi.fn(async () => ({ data })) };
    await expect(loadVeoCalendarInputs(db, 'owner', ['p1', 'p2'], '2026-11-01', '2026-11-30', null, { allPages: true })).rejects.toMatchObject({ status: 503 });
});
it('recovers a combined SQL timeout using bounded Page reads after the cooldown', async () => {
    const db = { rpc: vi.fn(async (name: string, a: any) => name === 'veo_scope'
        ? { data: { launch_at: '2026-11-01', page_ids: ['p1', 'p2'] } }
        : a.p_page === null ? { error: { code: '57014' } } : { data: slice(a.p_page, a.p_from, a.p_from) }) };
    const r = await loadVeoCalendarInputs(db, 'owner', ['p1', 'p2'], '2026-11-01', '2026-11-30', null, { allPages: true });
    expect(r.pages).toHaveLength(2); expect(db.rpc).toHaveBeenCalledTimes(4);
});
it('completes the actual connection guard recovery probe before starting parallel calendar slices', async () => {
    vi.useFakeTimers();
    try {
        const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const name = String(input).split('/').at(-1), args = JSON.parse(String(init?.body));
            if (name === 'veo_calendar_inputs' && args.p_page === null) return Response.json({ code: '57014' }, { status: 503 });
            await new Promise(resolve => setTimeout(resolve, 10));
            return Response.json(name === 'veo_scope' ? { launch_at: '2026-11-01', page_ids: ['p1', 'p2'] }
                : slice(args.p_page, args.p_from, args.p_from));
        });
        const fetcher = createSupabaseAvailabilityGate(upstream);
        const db = { rpc: (name: string, args: any) => ({ abortSignal: async (signal: AbortSignal) => {
            const response = await fetcher('https://database.example/rest/v1/rpc/' + name, { method: 'POST', body: JSON.stringify(args), signal });
            return { [response.ok ? 'data' : 'error']: await response.json() };
        } }) };
        const pending = loadVeoCalendarInputs(db, 'owner', ['p1', 'p2'], '2026-11-01', '2026-11-30', null, { allPages: true });
        await vi.advanceTimersByTimeAsync(3000);
        expect((await pending).pages).toHaveLength(2);
        expect(upstream).toHaveBeenCalledTimes(4);
        expect(String(upstream.mock.calls[1][0])).toContain('/veo_scope');
        expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
});
it('stops scheduling the remaining serial reads after a Page failure', async () => {
    let aborted = false;
    const db = { rpc: vi.fn((_name: string, a: any) => ({ abortSignal: (signal: AbortSignal) => a.p_page === 'bad'
        ? Promise.resolve({ error: { code: '42501' } })
        : new Promise((_resolve, reject) => signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true })) })) };
    await expect(loadVeoCalendarInputs(db, 'owner', ['bad', 'slow', 'never'], '2026-11-01', '2026-11-30', null)).rejects.toMatchObject({ status: 403 });
    expect(aborted).toBe(false); expect(db.rpc).toHaveBeenCalledTimes(1);
});
it('falls back after a combined read budget only when a fresh scope probe succeeds', async () => {
    vi.useFakeTimers();
    try {
        const db = { rpc: vi.fn((name: string, a: any) => name === 'veo_scope'
            ? Promise.resolve({ data: { launch_at: '2026-11-01', page_ids: ['p1', 'p2'] } })
            : a.p_page === null ? new Promise(() => {}) : Promise.resolve({ data: slice(a.p_page, a.p_from, a.p_from) })) };
        const result = loadVeoCalendarInputs(db, 'owner', ['p1', 'p2'], '2026-11-01', '2026-11-30', null, { allPages: true });
        await vi.advanceTimersByTimeAsync(12000);
        expect((await result).pages).toHaveLength(2);
        expect(db.rpc).toHaveBeenCalledWith('veo_scope', { p_actor: 'owner' }); expect(db.rpc).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
});
