import { NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase';
import { cleanupAbortedEventArchives } from '@/lib/veo-event-archive-worker.mjs';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: Request) {
    if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (process.env.VEO_WORKSPACE_ENABLED !== 'true' || process.env.VEO_EVENT_ARCHIVE_CLEANUP_ENABLED !== 'true') {
        return NextResponse.json({ skipped: 'disabled' });
    }
    try {
        const result = await cleanupAbortedEventArchives(getSupabaseAdmin(), { graceHours: 72, maxManifests: 16 });
        return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    } catch {
        return NextResponse.json({ error: 'Archive artifact cleanup deferred', retryable: true }, { status: 503 });
    }
}
