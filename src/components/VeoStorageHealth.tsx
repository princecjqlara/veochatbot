'use client';
import { useEffect, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { subscribeSharedJsonPolling, type SharedPollingSubscription } from '@/lib/shared-json-polling';
import { responseError } from '@/lib/retry-after';
const mb = (bytes: number | null | undefined) => bytes == null ? 'Unavailable' : (bytes / 1000000).toFixed(1) + ' MB';
const checkedAt = (stamp: string) => new Date(stamp).toLocaleString('en-PH', { timeZone: 'Asia/Manila' }) + ' PHT';
export default function VeoStorageHealth({ compact = false }: { compact?: boolean }) {
    const { data: session } = useSession();
    const scope = session?.user.id && session.user.role === 'owner' ? JSON.stringify([session.user.id, session.user.role]) : '';
    const polling = useRef<SharedPollingSubscription | null>(null);
    const [data, setData] = useState<any>(null), [error, setError] = useState('');
    useEffect(() => {
        setData(null);setError('');
        if (!scope) return;
        const subscription = subscribeSharedJsonPolling(scope, '/api/workspace/storage-health', {
            load: async signal => {
                const response = await fetch('/api/workspace/storage-health', { cache: 'no-store', signal }), body = await response.json();
                if (!response.ok) throw responseError(response, 'Database storage monitoring is unavailable. Check Collection health.');
                if (!['healthy', 'warning', 'critical', 'unknown'].includes(body.status)) throw Error('Database storage monitoring is unavailable. Check Collection health.');
                return body;
            },
            onData: body => { setData(body);setError(''); },
            onError: e => { if ([401, 403].includes((e as { status?: number })?.status || 0)) setData(null);setError(e instanceof Error ? e.message : 'Database monitoring unavailable'); }
        }, { intervalMs: 180000, maxDelayMs: 300000, immediate: true });
        polling.current = subscription;
        return () => { subscription.stop();if (polling.current === subscription) polling.current = null; };
    }, [scope]);
    const growth = data?.growth;
    const owner = growth?.owner_fresh ? growth.owner : null;
    const history = owner ?? data?.history_sample;
    const standby = data?.standby_sample;
    // Core allocation is read on every request. Disk and workload flags can
    // outlive their samples, and a missed check alone pauses optional work.
    const resourcePressure = data?.resource_metrics_fresh && data.resource_pressure;
    const currentWarning = data && (
        (data.metrics_fresh && ['critical', 'warning'].includes(data.status)) ||
        (data.backend !== 'local' && data.database_bytes >= 350_000_000) ||
        resourcePressure || history?.disk_pressure || history?.database_bytes >= 350_000_000);
    const stale = error || !data || data.status === 'unknown' || !data.maintenance_healthy ||
        !data.metrics_fresh || !data.resource_metrics_fresh || (growth && !owner);
    const forecast = growth && (growth.pause_imports || growth.core?.week_at_risk || owner?.week_at_risk);
    const healthy = !currentWarning && !stale && !forecast && !data?.optional_work_paused;
    if (!scope || compact && (!data && !error || healthy)) return null;
    const title = !data && !error ? 'Checking storage…' : error ? 'Storage check unavailable'
        : currentWarning ? 'Database needs attention' : stale ? 'Storage checks need updating'
        : data.optional_work_paused ? 'Optional work is paused'
        : forecast ? 'Storage within limits · Review growth' : 'Database is healthy';
    return <section aria-label="Database storage health" className={`rounded-xl border p-4 text-sm ${currentWarning || stale ? 'border-amber-300 bg-amber-50' : 'border-slate-200 bg-white'}`}>
        <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">{title}</h2><button type="button" className="underline" onClick={() => polling.current?.refresh()}>Recheck</button></div>
        {error && <p role="alert" className="mt-2">{error}</p>}
        {data && <div className="mt-3 space-y-2">
            {error && <p>Showing the last successful check.</p>}
            <div className={growth ? 'grid gap-2 sm:grid-cols-3' : ''}>
                <div className="rounded-lg border border-slate-200 bg-white p-3">
                    <p className="font-medium">{growth ? 'Core · Database 1' : 'Database'}</p>
                    <p className="text-lg font-semibold tabular-nums">{mb(data.database_bytes)}</p>
                    {growth && <p className="text-xs text-slate-600">Contact directory, active messages and sales</p>}
                    {data.metrics_fresh && <p className="text-xs text-slate-600">{mb(data.disk_available_bytes)} free on disk</p>}
                </div>
                {growth && <>
                    <div className="rounded-lg border border-slate-200 bg-white p-3">
                        <p className="font-medium">Database 2 · History</p>
                        <p className="text-lg font-semibold tabular-nums">{mb(history?.database_bytes)}</p>
                        <p className="text-xs text-slate-600">Completed message history for reports</p>
                        {history && <p className="text-xs text-slate-600">{mb(history.disk_available_bytes)} free on disk</p>}
                    </div>
                    <div className="rounded-lg border border-slate-200 bg-white p-3">
                        <p className="font-medium">Database 3 · Recovery</p>
                        <p className="text-xs text-slate-600">Encrypted backups of new history transfers</p>
                        {standby && <p className="text-lg font-semibold tabular-nums">{mb(standby.database_bytes)}</p>}
                        <p className="text-xs text-slate-600">{standby ? 'Excluded from active capacity.' : 'Monitored separately. No live reading here.'}</p>
                    </div>
                </>}
            </div>
            {data.checked_at && <p className="text-xs text-slate-600">Storage report from {checkedAt(data.checked_at)}</p>}
            {growth ? <p>Each database has a {mb(data.database_budget_bytes)} app budget. Historical imports pause at 350 MB or earlier. Optional work pauses at 400 MB. Incoming messages still need space on Core.</p>
                : <p>App budget of {mb(data.database_budget_bytes)}.</p>}
            {data.database_bytes > data.database_budget_bytes && <p>Above the app budget by {mb(data.database_bytes - data.database_budget_bytes)}. Check the Supabase Usage dashboard for the billing quota.</p>}
            {growth && <>
                {!owner && <p role="alert">{history ? 'Showing a live Database 2 reading. The scheduled check is stale.' : 'Database 2 measurements are unavailable or stale. Check the history connection.'}</p>}
                {history?.disk_pressure && <p role="alert">Database 2 is low on disk space.</p>}
                <div className="border-t border-slate-200 pt-2">
                    <h3 className="font-semibold">Busy-day forecast</h3>
                    {[growth.core,owner].map((g,i)=>g && <p key={i}>{i===0?'Core':'Database 2'} has {g.full_days} full days before 400 MB at {mb(g.stress_daily_bytes)} per day.
                        {g.delta_24h_bytes!=null && <> Actual change over about 24 hours was {g.delta_24h_bytes > 0 ? '+' : ''}{mb(g.delta_24h_bytes)}.</>}</p>)}
                    {forecast && <p>The forecast uses the higher of recent growth and historical busy days. Each database is assessed separately.</p>}
                </div>
                {growth.pause_imports && <p className="font-medium">Historical imports are paused {growth.core?.pause_growth || owner?.pause_growth ? 'to protect three busy days of capacity.' : 'until storage checks pass.'}</p>}
            </>}
            {!compact && data.metrics_fresh && data.wal_bytes != null && <p>PostgreSQL write-ahead log on disk uses {mb(data.wal_bytes)}. Supabase measures Logs Ingest separately.</p>}
            {!data.metrics_fresh && <p>Disk measurements are unavailable or stale. Recheck before starting a bulk import.</p>}
            {!data.maintenance_healthy && <p>Automatic cleanup has not completed recently. Check the database job before starting a bulk import.</p>}
            {!data.resource_metrics_fresh && <p>Memory and workload measurements are unavailable or stale. Historical imports require fresh measurements and sufficient capacity.</p>}
            {resourcePressure && <p>Historical imports are paused while the database recovers from {data.resource_pressure_reasons?.includes('low_memory') ? 'low available memory' : data.resource_pressure_reasons?.includes('high_swap') ? 'high swap use' : data.resource_pressure_reasons?.includes('load_spike') ? 'a recent workload spike' : data.resource_pressure_reasons?.includes('sustained_load') ? 'sustained heavy load' : 'recent resource pressure'}. They resume automatically after recovery.</p>}
            {!compact && data.resource_metrics_fresh && data.resources?.memory_total_bytes && <p>Available memory: {mb(data.resources.memory_available_bytes)} of {mb(data.resources.memory_total_bytes)}. Five-minute load: {Number(data.resources.load_5m).toFixed(2)} across {data.resources.cpu_count} CPUs.</p>}
            {!compact && data.resource_metrics_fresh && Number.isFinite(data.resources?.load_1m) && <p>One-minute load: {data.resources.load_1m.toFixed(2)}. Optional scans pause when this exceeds the CPU count, then resume after a recovery cooldown.</p>}
            {data.optional_work_paused && <p>Optional bulk syncs and enrichment are paused. Existing contacts, tags, knowledge and financial records are retained.</p>}
            {data.receipt_uploads_available === true && <p className="font-medium">CD and DD receipt uploads are available. A bulk data budget warning does not mean the disk is full.</p>}
            {data.receipt_uploads_available === false && <p className="font-medium">Receipt uploads are paused until sufficient free disk space can be confirmed.</p>}
            {!compact && <div className="text-xs text-slate-600">
                {data.metrics_ok_at && <p>Core disk last checked at {checkedAt(data.metrics_ok_at)}.</p>}
                {growth?.owner_checked_at && <p>Database 2 scheduled check at {checkedAt(growth.owner_checked_at)}.</p>}
                {data.maintenance_at && <p>Cleanup completed at {checkedAt(data.maintenance_at)}.</p>}
                <p>Free disk space accounts for database files, logs and system files. Recheck refreshes this report without restarting background jobs.</p>
            </div>}
        </div>}
        {compact && <Link href="/dashboard/workspace?view=sync" className="mt-2 inline-block font-semibold underline">Open Collection health</Link>}
    </section>;
}
