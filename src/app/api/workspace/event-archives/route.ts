import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { workspaceScope } from '@/lib/veo-workspace';
import { getSupabaseAdmin } from '@/lib/supabase';
import { readEventArchiveRecord } from '@/lib/veo-event-archive-worker.mjs';
import { readShardedEvent } from '@/lib/veo-shard-history.mjs';
import { readRoutedMessage } from '@/lib/veo-routed-reporting';
export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
    const session = await getSessionFromRequest(request);
    if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    try {
        const scope = await workspaceScope(session.user.id, request);
        if (scope?.role !== 'owner') return NextResponse.json({ error: 'Owner required' }, { status: 403 });
        const page = request.nextUrl.searchParams.get('page_id') || '', key = request.nextUrl.searchParams.get('event_key') || '';
        if (!/^[a-f0-9-]{36}$/i.test(page) || !key || key.length > 2000) return NextResponse.json({ error: 'A Page and exact event key are required' }, { status: 400 });
        const db = getSupabaseAdmin(request.signal);
        const migrated = process.env.VEO_SHARD_02_READS === 'true'
            ? await readShardedEvent(db, session.user.id, page, key, request.signal) : null;
        if (migrated == null && process.env.VEO_SHARD_02_READS === 'true') {
            const actor=session.user.id;
            const record=await readRoutedMessage(page,key,()=>db.rpc('veo_routed_message',
                {p_actor:actor,p_page:page,p_key:key}),request.signal);
            if (record) return NextResponse.json({record,archived:false},{headers:{'Cache-Control':'no-store'}});
        }
        const line = migrated ?? await readEventArchiveRecord(db, session.user.id, page, key, { signal: request.signal });
        if (!line) return NextResponse.json({ error: 'Archived event not found' }, { status: 404 });
        return new NextResponse('{"record":' + line + ',"archived":true}', { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    } catch (error: any) {
        return NextResponse.json({ error: 'Archived event unavailable' }, { status: error?.code === '42501' ? 403 : 503, headers: { 'Cache-Control': 'no-store' } });
    }
}
