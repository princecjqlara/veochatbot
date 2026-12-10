import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase';
import { readStorageMetrics } from '@/lib/veo-storage-health';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;
export async function GET(request: NextRequest) {
    if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (process.env.VEO_WORKSPACE_ENABLED !== 'true') return NextResponse.json({ skipped: true });
    const db = getSupabaseAdmin();let metrics: any = { available: false };
    try { metrics = await readStorageMetrics(); } catch { /* Record unavailable monitoring instead of a healthy result. */ }
    try {
        const recorded = await db.rpc('veo_record_storage_metrics', { p_metrics: metrics });
        if (recorded.error || !recorded.data) throw Error('Storage monitor checkpoint unavailable');
        const phases = await db.rpc('veo_maintenance_phase_status');
        const phaseHealthy = !phases.error && phases.data?.healthy === true;
        const healthy = recorded.data.status === 'healthy' && recorded.data.maintenance_healthy && recorded.data.resource_metrics_fresh === true && recorded.data.resource_pressure === false && phaseHealthy;
        if (!healthy) console.warn('[DATABASE_HEALTH] Database requires attention', { status: recorded.data.status, maintenanceHealthy: recorded.data.maintenance_healthy,
            resourceMetricsFresh: recorded.data.resource_metrics_fresh, resourcePressure: recorded.data.resource_pressure_reasons, maintenancePhasesHealthy: phaseHealthy });
        // A budget warning keeps optional imports paused. A successful fresh
        // measurement should still keep the monitoring schedule on cadence.
        const budgetWarning = recorded.data.database_bytes > recorded.data.database_budget_bytes
            && recorded.data.metrics_fresh === true && recorded.data.resource_metrics_fresh === true
            && recorded.data.disk_available_bytes >= 570425344 && recorded.data.maintenance_healthy === true
            && recorded.data.resource_pressure === false && phaseHealthy;
        const ok = healthy || budgetWarning;
        return NextResponse.json({ ...recorded.data, ok, healthy, maintenance_phases_healthy: phaseHealthy,
            maintenance_phases: phases.error ? null : phases.data?.phases }, { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
    } catch { return NextResponse.json({ ok: false, error: 'Storage health is temporarily unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } }); }
}
