import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase';
import { readStorageMetrics } from '@/lib/veo-storage-health';
import { readOwnerCapacity } from '@/lib/veo-owner-capacity.mjs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;
export async function GET(request: NextRequest) {
    if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (process.env.VEO_WORKSPACE_ENABLED !== 'true') return NextResponse.json({ skipped: true });
    const db = getSupabaseAdmin();
    const paired = process.env.VEO_SHARD_02_READS === 'true' && process.env.VEO_LOCAL_BACKEND !== 'true';
    const [primary, owner] = await Promise.all([
        readStorageMetrics().catch(() => ({available:false})),
        paired ? readOwnerCapacity(process.env,AbortSignal.any([request.signal,AbortSignal.timeout(8000)]))
            .catch(() => ({available:false})) : null
    ]);
    const metrics = owner ? {...primary,history_owner:owner} : primary;
    try {
        const checkpoint = await db.rpc('veo_record_scheduler_health', { p_metrics: metrics });
        // A missing function means an older schema. Never repeat a write on a timeout.
        const legacy = checkpoint.error?.code === 'PGRST202';
        const recorded = legacy
            ? await db.rpc('veo_record_storage_metrics', { p_metrics: metrics })
            : { data: checkpoint.data?.health, error: checkpoint.error };
        if (recorded.error || !recorded.data) throw Error('Storage monitor checkpoint unavailable');
        const snapshot = legacy ? await db.rpc('veo_scheduler_health_snapshot').then(
            result => result.error ? null : result.data, () => null) : checkpoint.data?.snapshot;
        const combined = snapshot?.work?.version === 1 && typeof snapshot.phases?.healthy === 'boolean';
        const phases = combined ? { data: snapshot.phases, error: null } : await db.rpc('veo_maintenance_phase_status');
        const phaseHealthy = !phases.error && phases.data?.healthy === true;
        // A failed or missing probe restores ordinary scheduling.
        let ready: Record<string, boolean> = {};
        try {
            const work = combined ? { data: snapshot.work, error: null } : await db.rpc('veo_scheduler_work');
            if (!work.error && work.data?.version === 1) ready = work.data.ready || {};
        } catch { /* Older databases keep their normal recovery schedules. */ }
        // Avoid jobs whose own capacity checks would immediately defer them.
        // The runner expires these hints after 75 seconds. Mandatory queues
        // (especially financial upkeep and event collection) stay independent.
        const pressure = metrics.available === true && recorded.data.resource_metrics_fresh === true
            && recorded.data.optional_work_paused === true;
        const growth = recorded.data.growth;
        const ownerOk = (!growth && !paired) || (paired && owner?.available === true && growth?.owner_fresh === true);
        const growthAlert = !ownerOk || growth?.pause_imports || growth?.core?.week_at_risk || growth?.owner?.week_at_risk;
        const schedulerWork = { version: 1, checked_at: new Date().toISOString(), ready: {
            ...ready, '/api/cron/chatbot': process.env.VEO_CHATBOT_ENABLED === 'true' && !pressure,
            // Legacy hints cover Core only. Remote recovery must still run.
            ...(process.env.VEO_CONVERSATION_ROUTING === 'true' && snapshot?.routed_due !== false ? { '/api/cron/workspace-events':true } : {}),
            ...(pressure || growth?.pause_imports || !ownerOk ? { '/api/cron/contact-profiles': false, '/api/cron/messaging-auto-tag': false } : {})
        } };
        const healthy = recorded.data.status === 'healthy' && recorded.data.maintenance_healthy && recorded.data.resource_metrics_fresh === true && recorded.data.resource_pressure === false && phaseHealthy && !growthAlert;
        // A successfully recorded warning is not a failed monitoring request.
        // Keep collecting fresh measurements while the reported condition lasts.
        const monitoringOk = metrics.available === true && recorded.data.resource_metrics_fresh === true && ownerOk;
        // A persistent stress warning is displayed in the owner UI. Avoid one
        // identical log entry every minute while this warning is active.
        if (!monitoringOk || !phaseHealthy || recorded.data.status==='critical') console.warn('[DATABASE_HEALTH] Database requires attention', { status: recorded.data.status, maintenanceHealthy: recorded.data.maintenance_healthy,
            resourceMetricsFresh: recorded.data.resource_metrics_fresh, resourcePressure: recorded.data.resource_pressure_reasons, maintenancePhasesHealthy: phaseHealthy });
        return NextResponse.json({ ...recorded.data, scheduler_work: schedulerWork, ok: monitoringOk, healthy, maintenance_phases_healthy: phaseHealthy,
            maintenance_phases: phases.error ? null : phases.data?.phases }, { status: monitoringOk ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
    } catch { return NextResponse.json({ ok: false, error: 'Storage health is temporarily unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } }); }
}
