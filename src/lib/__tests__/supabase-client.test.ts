import { afterEach, beforeEach, expect, it, vi } from 'vitest';
let getSupabaseAdmin: typeof import('../supabase')['getSupabaseAdmin'];

beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://vhtbmdizugnxkgocmruq.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');
    vi.stubEnv('VEO_PAGE_SCOPE_ENFORCED', 'false');
    ({getSupabaseAdmin} = await import('../supabase'));
});

it('keeps live permission reads available when a background query opens the ordinary circuit',async()=>{
    const fetcher=vi.fn().mockResolvedValueOnce(Response.json({code:'57014',message:'Statement timed out'},{status:503})).mockResolvedValueOnce(Response.json({user_id:'member',role:'member',launch_at:'2026-11-05'}));
    vi.stubGlobal('fetch',fetcher);
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).error).not.toBeNull();
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).error?.code).toBe('SUPABASE_CIRCUIT_OPEN');
    const access=getSupabaseAdmin(undefined,'access');expect(access).toBe(getSupabaseAdmin(undefined,'access'));
    expect((await access.rpc('veo_access_context',{p_actor:'member'})).data).toMatchObject({role:'member'});
    expect(fetcher).toHaveBeenCalledTimes(2);
});
it('keeps sign-in and team writes available after unrelated failures without retrying either write', async () => {
    const fetcher = vi.fn()
        .mockResolvedValueOnce(Response.json({code:'57014'}, {status:503}))
        .mockResolvedValueOnce(Response.json({code:'57014'}, {status:503}))
        .mockResolvedValueOnce(Response.json({id:'test'}))
        .mockResolvedValueOnce(Response.json({id:'new'}));
    vi.stubGlobal('fetch', fetcher);
    await getSupabaseAdmin().rpc('veo_maintenance');
    await getSupabaseAdmin(undefined, 'access').rpc('veo_access_context');
    expect((await getSupabaseAdmin(undefined, 'login').rpc('veo_login_context')).data).toEqual({id:'test'});
    expect((await getSupabaseAdmin(undefined, 'team').rpc('veo_action')).data).toEqual({id:'new'});
    expect(fetcher).toHaveBeenCalledTimes(4);
});
it('still fails closed when the permission database itself is unavailable',async()=>{
    const fetcher=vi.fn(async()=>Response.json({code:'PGRST002',message:'Database unavailable'},{status:503}));vi.stubGlobal('fetch',fetcher);
    const access=getSupabaseAdmin(undefined,'access');expect((await access.rpc('veo_access_context',{p_actor:'member'})).error).not.toBeNull();
    expect((await access.rpc('veo_access_context',{p_actor:'member'})).error?.code).toBe('SUPABASE_CIRCUIT_OPEN');expect(fetcher).toHaveBeenCalledOnce();
});
it('keeps basic workspace reads available after a heavy query opens its own circuit',async()=>{
    const fetcher=vi.fn().mockResolvedValueOnce(Response.json({code:'57014',message:'Statement timed out'},{status:503}))
        .mockResolvedValueOnce(Response.json({accounts:[]}));
    vi.stubGlobal('fetch',fetcher);
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).error).not.toBeNull();
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).error?.code).toBe('SUPABASE_CIRCUIT_OPEN');
    const interactive=getSupabaseAdmin(undefined,'interactive');expect(interactive).toBe(getSupabaseAdmin(undefined,'interactive'));
    expect((await interactive.rpc('veo_account_directory')).data).toEqual({accounts:[]});
    expect(fetcher).toHaveBeenCalledTimes(2);
});
it('keeps calendar recovery independent of a failing background worker', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ code: '57014' }, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ pages: [] }));
    vi.stubGlobal('fetch', fetcher);
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).error).not.toBeNull();
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).error?.code).toBe('SUPABASE_CIRCUIT_OPEN');
    const calendar = getSupabaseAdmin(undefined, 'calendar');
    expect(calendar).toBe(getSupabaseAdmin(undefined, 'calendar'));
    expect((await calendar.rpc('veo_calendar_inputs')).data).toEqual({ pages: [] });
    expect(fetcher).toHaveBeenCalledTimes(2);
});
it.each([
    { purpose: 'calendar' as const, first: 'veo_calendar_inputs', second: 'veo_salary_report', queued: 'veo_scope' },
    { purpose: 'reports' as const, first: 'veo_operations', second: 'veo_salary_report', queued: 'veo_business_insights' },
    { purpose: 'receipts' as const, first: 'veo_deal_review_context', second: 'veo_deal_reviews_page', queued: 'veo_deal_review_access' }
])('limits concurrent $purpose reads and queues only its declared read RPCs', async ({ purpose, first, second, queued: queuedRpc }) => {
    const pending: Array<(response: Response) => void> = [];
    const fetcher = vi.fn(() => pending.length < 2 ? new Promise<Response>(resolve => pending.push(resolve)) : Promise.resolve(Response.json({ ok: true })));
    vi.stubGlobal('fetch', fetcher);
    const calendar = getSupabaseAdmin(undefined, purpose);
    const active = [Promise.resolve(calendar.rpc(first)), Promise.resolve(calendar.rpc(second))];
    await new Promise(resolve => setTimeout(resolve, 0));
    const queued = Promise.resolve(calendar.rpc(queuedRpc));
    const rejected = await calendar.rpc('veo_apply_telegram_observations');
    expect(rejected.error?.code).toBe('SUPABASE_CAPACITY_BUSY');
    expect(fetcher).toHaveBeenCalledTimes(2);
    pending.forEach(resolve => resolve(Response.json({ ok: true })));
    expect((await queued).data).toEqual({ ok: true });
    await Promise.all(active);
    expect(fetcher).toHaveBeenCalledTimes(3);
});
it('keeps salary reads available when background slots are occupied', async () => {
    const pending: Array<(response: Response) => void> = [];
    const fetcher = vi.fn((input: RequestInfo | URL) => String(input).endsWith('/veo_maintenance')
        ? new Promise<Response>(resolve => pending.push(resolve)) : Promise.resolve(Response.json({ days: [] })));
    vi.stubGlobal('fetch', fetcher);
    const active = Array.from({ length: 4 }, () => Promise.resolve(getSupabaseAdmin().rpc('veo_maintenance')));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect((await getSupabaseAdmin().rpc('veo_salary_report')).error?.code).toBe('SUPABASE_CAPACITY_BUSY');
    expect((await getSupabaseAdmin(undefined, 'reports').rpc('veo_salary_report')).data).toEqual({ days: [] });
    expect(fetcher).toHaveBeenCalledTimes(5);
    pending.forEach(resolve => resolve(Response.json(true))); await Promise.all(active);
});
it('retains outage protection on the report client without blocking ordinary healthy work', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ code: 'PGRST002' }, { status: 503 })).mockResolvedValueOnce(Response.json(true));
    vi.stubGlobal('fetch', fetcher);
    const reports = getSupabaseAdmin(undefined, 'reports');
    expect((await reports.rpc('veo_salary_report')).error).not.toBeNull();
    expect((await reports.rpc('veo_salary_report')).error?.code).toBe('SUPABASE_CIRCUIT_OPEN');
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).data).toBe(true); expect(fetcher).toHaveBeenCalledTimes(2);
});
it('fails closed on a real receipt database outage without replaying its save', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ code: 'PGRST002', message: 'Database unavailable' }, { status: 503 }))
        .mockResolvedValueOnce(Response.json(true));
    vi.stubGlobal('fetch', fetcher);
    const receipts = getSupabaseAdmin(undefined, 'receipts');
    expect((await receipts.rpc('veo_submit_deal_review')).error).not.toBeNull();
    expect((await receipts.rpc('veo_submit_deal_review')).error?.code).toBe('SUPABASE_CIRCUIT_OPEN');
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).data).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
});
it('gates an actual interactive database outage without blocking an independent healthy worker',async()=>{
    const fetcher=vi.fn().mockResolvedValueOnce(Response.json({code:'PGRST002',message:'Database unavailable'},{status:503}))
        .mockResolvedValueOnce(Response.json({ok:true}));
    vi.stubGlobal('fetch',fetcher);
    const interactive=getSupabaseAdmin(undefined,'interactive');
    expect((await interactive.rpc('veo_account_directory')).error).not.toBeNull();
    expect((await interactive.rpc('veo_account_directory')).error?.code).toBe('SUPABASE_CIRCUIT_OPEN');
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).data).toEqual({ok:true});
    expect(fetcher).toHaveBeenCalledTimes(2);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });
it('reserves a separate live webhook path when optional background work is unavailable', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ code: 'PGRST002' }, { status: 503 })).mockResolvedValue(Response.json(true));
    vi.stubGlobal('fetch', fetcher);
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).error).not.toBeNull();
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).error?.code).toBe('SUPABASE_CIRCUIT_OPEN');
    const ingest = getSupabaseAdmin(undefined, 'ingest');
    expect(ingest).toBe(getSupabaseAdmin(undefined, 'ingest'));
    expect((await ingest.rpc('veo_ingest_event', {})).data).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
});

it('cancels all work on the request client without affecting other requests or replaying writes', async () => {
    const fetch = vi.fn(async () => new Response('[]', { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    const parent = new AbortController();
    const scoped = getSupabaseAdmin(parent.signal);
    expect((await scoped.from('veo_tenants').select('id')).error).toBeNull();
    parent.abort();
    expect((await scoped.rpc('veo_apply_telegram_observations', {})).error).not.toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    expect((await getSupabaseAdmin().from('veo_tenants').select('id')).error).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
});

it('respects an individual query cancellation as well as the request deadline', async () => {
    vi.useFakeTimers();
    let transport: AbortSignal | undefined;
    const fetch = vi.fn((_input, init) => new Promise((_resolve, reject) => {
        transport = init.signal;
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }));
    vi.stubGlobal('fetch', fetch);
    const request = new AbortController(), query = new AbortController();
    const pending = Promise.resolve(getSupabaseAdmin(request.signal).from('veo_tenants').select('id').abortSignal(query.signal));
    await vi.advanceTimersByTimeAsync(0);
    query.abort();
    expect((await pending).error).not.toBeNull();
    expect(transport?.aborted).toBe(true);
    expect(request.signal.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
});
