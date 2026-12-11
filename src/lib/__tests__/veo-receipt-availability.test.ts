import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const m = vi.hoisted(() => ({ scope: vi.fn(), queue: vi.fn() }));
vi.mock('@/lib/veo-deal-review', async original => ({ ...await original<any>(), dealReviewScope: m.scope }));
vi.mock('@/lib/veo-reviewed-delivery', () => ({ queueReviewedDelivery: m.queue }));

beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://vhtbmdizugnxkgocmruq.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');
    vi.stubEnv('VEO_PAGE_SCOPE_ENFORCED', 'false');
    m.scope.mockResolvedValue({ user_id: id(1), tenant_id: id(4), role: 'member', launch_at: '2026-11-05' });
    m.queue.mockResolvedValue({ state: 'awaiting_review' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith('/rpc/veo_maintenance')) return Response.json({ code: '57014', message: 'Statement timed out' }, { status: 503 });
        if (url.pathname.endsWith('/rpc/veo_deal_review_context')) return Response.json({ page_id: id(5), contact_id: id(2), seller_id: id(1) });
        if (url.pathname.endsWith('/rpc/veo_storage_status')) return Response.json({ status: 'critical', database_bytes: 542000000,
            metrics_fresh: true, disk_size_bytes: 2000000000, disk_available_bytes: 1100000000 });
        if (url.pathname.endsWith('/rpc/veo_submit_deal_review')) return Response.json({ id: id(7), status: 'pending' });
        if (url.pathname.endsWith('/contacts')) return Response.json({ id: id(2), page_id: id(5), name: 'Client' });
        if (url.pathname.endsWith('/veo_order_facts') || url.pathname.endsWith('/veo_closed_deals')) return Response.json([]);
        if (url.pathname.endsWith('/veo_photo_objects')) return Response.json(null, { status: 201 });
        if (url.pathname.endsWith('/veo_deal_review_photos')) return Response.json({ id: id(6), slot: 'payment' }, { status: 201 });
        if (url.pathname.startsWith('/storage/v1/object/')) return Response.json({ Key: 'test-photo' });
        throw Error('Unexpected receipt dependency: ' + url.pathname);
    }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

async function backgroundFailure() {
    const { getSupabaseAdmin } = await import('../supabase');
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).error?.code).toBe('57014');
    expect((await getSupabaseAdmin().rpc('veo_maintenance')).error?.code).toBe('SUPABASE_CIRCUIT_OPEN');
}

it('loads the current client and seller orders while a background timeout is cooling down', async () => {
    await backgroundFailure();
    const { GET } = await import('../../app/api/workspace/deal-reviews/client/route');
    const response = await GET(new NextRequest('https://veo.test/api/workspace/deal-reviews/client?' + new URLSearchParams({ contact_id: id(2), seller_id: id(1) })));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ contact: { id: id(2) }, orders: [], closed_deals: [], payments: [] });
});

it('uploads required evidence during background recovery while preserving the physical storage check', async () => {
    await backgroundFailure();
    const { POST } = await import('../../app/api/workspace/deal-reviews/upload/route');
    const body = new FormData();
    for (const [key, value] of Object.entries({ contact_id: id(2), seller_id: id(1), request_id: id(3), slot: 'payment', receipt_kind: 'done' })) body.set(key, value);
    body.set('photo', new Blob([new Uint8Array([255, 216, 255, 224])], { type: 'image/jpeg' }), 'receipt.jpg');
    const response = await POST(new NextRequest('https://veo.test/api/workspace/deal-reviews/upload', { method: 'POST', headers: { Origin: 'https://veo.test' }, body }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ photo: { id: id(6), slot: 'payment' } });
});

it.each(['closed', 'done'])('saves a %s deal once while an unrelated background circuit is open', async receipt_kind => {
    await backgroundFailure();
    const { POST } = await import('../../app/api/workspace/deal-reviews/route');
    const response = await POST(new NextRequest('https://veo.test/api/workspace/deal-reviews', { method: 'POST',
        headers: { Origin: 'https://veo.test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'submit', request_id: id(3), contact_id: id(2), seller_id: id(1), receipt_kind,
            photo_ids: [id(6), id(8), id(9)], total_price: '1000', closed_amount: '300', done_amount: '1000', currency: 'PHP', occurred_at: '2026-11-28T12:00:00+08:00' }) }));
    expect(response.status).toBe(202);
    expect((await response.json()).review.status).toBe('pending');
    const writes = vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes('/rpc/veo_submit_deal_review'));
    expect(writes).toHaveLength(1);
    expect(m.queue).toHaveBeenCalledOnce();
});
