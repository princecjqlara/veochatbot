import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { getSupabaseAdmin } from '@/lib/supabase';
import { uuid, workspaceScope } from '@/lib/veo-workspace';
import { readContactList } from '@/lib/veo-contact-read.mjs';
export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
    return workspaceService(() => handleGET(request));
}
async function handleGET(request: NextRequest) {
    const session = await getSessionFromRequest(request);
    if (!session?.user.id) return NextResponse.json({ error: 'Sign in required' }, { status: 401 });
    const params = request.nextUrl.searchParams, page = params.get('page_id') || null, search = (params.get('search') || '').trim();
    const offset = Number(params.get('offset') || 0);
    if ((page && !uuid(page)) || search.length > 200 || !Number.isSafeInteger(offset) || offset < 0 || offset > 10000000) return NextResponse.json({ error: 'Invalid contact filters' }, { status: 400 });
    const db = getSupabaseAdmin(undefined, 'interactive');
    const scope = await workspaceScope(session.user.id, request);
    if (!scope || (scope.user_id && scope.user_id !== session.user.id)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    const pages = await db.from('pages').select('id,name').in('id', scope.page_ids).order('name');
    if (pages.error) return NextResponse.json({ error: 'Page search unavailable' }, { status: 503 });
    const result = await readContactList(db, { ...scope, user_id: session.user.id }, pages.data || [], page, search, offset, request.signal);
    if (result.error) return NextResponse.json({ error: result.error.code === '42501' ? 'Forbidden' : 'Contact search is unavailable. Please retry.' }, { status: result.error.code === '42501' ? 403 : 503 });
    return NextResponse.json({ ...result.data, pages: pages.data || [] }, { headers: { 'Cache-Control': 'no-store' } });
}
import { workspaceService } from '@/lib/workspace-service';
