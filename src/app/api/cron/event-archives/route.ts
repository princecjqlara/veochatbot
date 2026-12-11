import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase';
import { runEventArchive } from '@/lib/veo-event-archive-worker.mjs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
export async function GET(request: NextRequest) {
    if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (process.env.VEO_WORKSPACE_ENABLED !== 'true' || process.env.VEO_EVENT_ARCHIVE_ENABLED !== 'true') return NextResponse.json({ skipped: 'disabled' });
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 40000);
    try {
        const result = await runEventArchive(getSupabaseAdmin(controller.signal), { enabled: true, maxBatches: 4, maxMs: 20000 });
        return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store', ...(result.deferred ? { 'Retry-After': '3600' } : {}) } });
    } catch {
        return NextResponse.json({ error: 'Event archiving deferred; existing records retained', retryable: true },
            { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '3600' } });
    } finally { clearTimeout(timer); }
}
