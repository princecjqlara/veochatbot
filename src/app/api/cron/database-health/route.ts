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
        // Both reads describe one instant. Keep the metrics write independent
        // so an unavailable optional queue probe cannot roll it back.
        const snapshot = await db.rpc('veo_scheduler_health_snapshot').then(
            result => result.error ? null : result.data, () => null);
        const combined = snapshot?.work?.version === 1 && typeof snapshot.phases?.healthy === 'boolean';
        const phases = combined ? { data: snapshot.phases, error: null } : await db.rpc('veo_maintenance_phase_status');
        const phaseHealthy = !phases.error && phases.data?.healthy === true;
        // A failed or missing probe restores ordinary scheduling.
        let ready: Record<string, boolean> = {};
        try {
            const work = combined ? { data: snapshot.work, error: null } : await db.rpc('veo_scheduler_work');
            if (!work.error && work.data?.version === 1) ready = work.data.ready || {};
        } catch { /* Older databases keep their normal recovery schedules. */ }
        const schedulerWork = { version: 1, checked_at: new Date().toISOString(), ready: {
            ...ready, '/api/cron/chatbot': process.env.VEO_CHATBOT_ENABLED === 'true'
        } };
        const healthy = recorded.data.status === 'healthy' && recorded.data.maintenance_healthy && recorded.data.resource_metrics_fresh === true && recorded.data.resource_pressure === false && phaseHealthy;
        // A successfully recorded warning is not a failed monitoring request.
        // Keep collecting fresh measurements while the reported condition lasts.
        const monitoringOk = metrics.available === true && recorded.data.resource_metrics_fresh === true;
        if (!healthy) console.warn('[DATABASE_HEALTH] Database requires attention', { status: recorded.data.status, maintenanceHealthy: recorded.data.maintenance_healthy,
            resourceMetricsFresh: recorded.data.resource_metrics_fresh, resourcePressure: recorded.data.resource_pressure_reasons, maintenancePhasesHealthy: phaseHealthy });
        return NextResponse.json({ ...recorded.data, scheduler_work: schedulerWork, ok: monitoringOk, healthy, maintenance_phases_healthy: phaseHealthy,
            maintenance_phases: phases.error ? null : phases.data?.phases }, { status: monitoringOk ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
    } catch { return NextResponse.json({ ok: false, error: 'Storage health is temporarily unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } }); }
}
