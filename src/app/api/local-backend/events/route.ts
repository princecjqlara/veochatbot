import { NextRequest } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export async function GET(request: NextRequest) {
    if (process.env.VEO_LOCAL_BACKEND !== 'true') return new Response(null, { status: 404 });
    try {
        const session = await getSessionFromRequest(request);
        if (!session?.user.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
        const page = request.nextUrl.searchParams.get('page_id') || '';
        if (!/^[a-f0-9-]{36}$/.test(page)) return Response.json({ error: 'Invalid Page' }, { status: 400 });
        const url = new URL('http://127.0.0.1:54342/events');
        url.searchParams.set('actor', session.user.id);url.searchParams.set('page', page);
        url.searchParams.set('expires', String(Date.parse(session.expires)/1000));
        const upstream = await fetch(url, { headers: { 'x-pilot-control': process.env.VEO_LOCAL_CONTROL_SECRET! }, signal: request.signal, cache: 'no-store' });
        if (!upstream.ok) return Response.json({ error: upstream.status === 403 ? 'Forbidden' : 'Live updates unavailable' }, { status: upstream.status });
        return new Response(upstream.body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' } });
    } catch (error: any) { return Response.json({ error: 'Live updates unavailable' }, { status: error?.status === 403 ? 403 : 503 }); }
}
