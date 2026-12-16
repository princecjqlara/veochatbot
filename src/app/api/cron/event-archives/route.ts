import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase';
import { readStorageMetrics } from '@/lib/veo-storage-health';
import { runEventArchive } from '@/lib/veo-event-archive-worker.mjs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
export async function GET(request: NextRequest) {
    if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const automatic = process.env.VEO_AUTOMATIC_EVENT_ARCHIVE === 'true';
    const enabled = automatic || (process.env.VEO_HISTORY_TRANSFERS_ENABLED === 'true' && process.env.VEO_EVENT_ARCHIVE_ENABLED === 'true');
    if (process.env.VEO_WORKSPACE_ENABLED !== 'true' || !enabled ||
        process.env.VEO_HISTORY_TRANSFERS_ENABLED === 'false' || process.env.VEO_EVENT_ARCHIVE_ENABLED === 'false' ||
        process.env.VEO_DATABASE_RECOVERY_MODE === 'true' || Date.parse(process.env.VEO_BACKGROUND_PAUSED_UNTIL || '') > Date.now())
        return NextResponse.json({ skipped: 'disabled' });
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 40000);
    try {
        const db = getSupabaseAdmin(controller.signal);
        const defer = (reason: string) => NextResponse.json({ deferred: true, skipped: reason, archived_rows: 0, batches: 0 },
            { headers: { 'Cache-Control': 'no-store', 'Retry-After': '3600' } });
        const gate = await db.rpc('veo_event_archive_readiness');
        if (gate.error || !gate.data) throw Error('Archive readiness unavailable');
        if (gate.data.ready !== true) return defer(gate.data.reason || 'unavailable');
        const maxBatches = gate.data.max_batches === undefined ? 4 : gate.data.max_batches;
        if (!Number.isInteger(maxBatches) || maxBatches < 1 || maxBatches > 4) return defer('capacity');
        let health = await db.rpc('veo_storage_status');
        if (health.error || !health.data) throw Error('Archive health unavailable');
        if (!health.data.metrics_fresh || !health.data.resource_metrics_fresh) {
            const metrics = await readStorageMetrics();
            health = await db.rpc('veo_record_storage_metrics', { p_metrics: metrics });
        }
        const state = health.data;
        if (health.error || state?.metrics_fresh !== true || state.resource_metrics_fresh !== true ||
            state.resource_pressure !== false || state.optional_work_paused !== false ||
            !(Number(state.database_bytes) > 0 && Number(state.database_bytes) < 400000000))
            return defer('capacity');
        const result = await runEventArchive(db, { enabled: true, maxBatches, maxMs: 20000, gzipLevel: 3 });
        return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store', ...(result.deferred ? { 'Retry-After': '3600' } : {}) } });
    } catch {
        return NextResponse.json({ error: 'Event archiving deferred; existing records retained', retryable: true },
            { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '3600' } });
    } finally { clearTimeout(timer); }
}
