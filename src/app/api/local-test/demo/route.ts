import { NextRequest } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { workspaceScope, uuid } from '@/lib/veo-workspace';
import { getSupabaseAdmin } from '@/lib/supabase';
export const dynamic = 'force-dynamic';
export async function POST(request: NextRequest) {
    if (process.env.VEO_LOCAL_TEST !== 'true') return new Response(null, { status: 404 });
    if (request.headers.get('origin') !== 'http://127.0.0.1:3210') return Response.json({ error: 'Forbidden' }, { status: 403 });
    try {
        const session = await getSessionFromRequest(request);
        if (!session?.user.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
        const body = await request.json(), scope = await workspaceScope(session.user.id, request);
        if (!uuid(body.page_id) || !scope?.page_ids.includes(body.page_id)) return Response.json({ error: 'Forbidden' }, { status: 403 });
        if (body.action === 'substitute') {
            if (scope.role !== 'owner' || !['facebook','telegram','email','model'].includes(body.integration)) return Response.json({ error: 'Forbidden' }, { status: 403 });
            const result = await fetch('http://127.0.0.1:54332/substitutes/' + body.integration, { method: 'POST',
                headers: { 'x-pilot-control': process.env.VEO_LOCAL_CONTROL_SECRET!, 'content-type': 'application/json' }, body: JSON.stringify({ test: true }) });
            return Response.json(await result.json(), { status: result.status });
        }
        if (!uuid(body.contact_id) || typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120)
            return Response.json({ error: 'A contact and a name up to 120 characters are required' }, { status: 400 });
        const result = await getSupabaseAdmin(request.signal).from('contacts').update({ name: body.name.trim() })
            .eq('id', body.contact_id).eq('page_id', body.page_id).select('id,page_id,name').maybeSingle();
        if (result.error) return Response.json({ error: 'Contact save unavailable' }, { status: 503 });
        if (!result.data) return Response.json({ error: 'Contact not found' }, { status: 404 });
        return Response.json({ contact: result.data }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error: any) { return Response.json({ error: error?.status === 403 ? 'Forbidden' : 'Local test unavailable' }, { status: error?.status === 403 ? 403 : 503 }); }
}
