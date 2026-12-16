'use client';
import { useEffect, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { subscribeSharedJsonPolling, type SharedPollingSubscription } from '@/lib/shared-json-polling';
import { responseError } from '@/lib/retry-after';
const mb = (bytes: number | null | undefined) => bytes == null ? 'Unavailable' : (bytes / 1000000).toFixed(1) + ' MB';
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
    const growthAlert = growth && (!growth.owner_fresh || growth.pause_imports || growth.core?.week_at_risk || growth.owner?.week_at_risk);
    const healthy = data?.status === 'healthy' && data?.maintenance_healthy && data?.metrics_fresh && data?.resource_metrics_fresh && !data?.resource_pressure && !error && !growthAlert;
    if (!scope || compact && (!data && !error || healthy)) return null;
    return <section aria-label="Database storage health" className={`rounded-xl border p-4 text-sm ${healthy ? 'border-slate-200 bg-white' : 'border-amber-300 bg-amber-50'}`}>
        <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">{healthy ? 'Database is healthy' : 'Database needs attention'}</h2><button type="button" className="underline" onClick={() => polling.current?.refresh()}>Recheck</button></div>
        {error && <p role="alert" className="mt-2">{error}</p>}
        {!data && !error && <p role="status" className="mt-2">Checking storage…</p>}
        {data && <div className="mt-2 space-y-1"><p>Database: {mb(data.database_bytes)} of a {mb(data.database_budget_bytes)} app budget. Data disk available: {mb(data.disk_available_bytes)} of {mb(data.disk_size_bytes)}.</p>
            {growth && <>
                {growth.core && <p>Core has {mb(Math.max(0,growth.core.remaining_bytes))} left before optional work pauses at 400 MB.</p>}
                {growth.owner_fresh && growth.owner ? <p>Database 2 uses {mb(growth.owner.database_bytes)}. Free disk space is {mb(growth.owner.disk_available_bytes)}.</p>
                    : <p role="alert">Database 2 measurements are unavailable or stale. Check the history connection.</p>}
                {growth.owner?.disk_pressure && <p role="alert">Database 2 is low on disk space.</p>}
                {[growth.core,growth.owner].map((g,i)=>g && <p key={i}>{i===0?'Core':'Database 2'} could sustain {g.full_days} full days at {mb(g.stress_daily_bytes)} per day before the 400 MB threshold.
                    {g.delta_24h_bytes!=null && <> Net change over roughly 24 hours was {mb(g.delta_24h_bytes)}.</>}</p>)}
                {growthAlert && <p>Review capacity before increasing traffic. The estimate tests each database separately against the higher of measured growth and historical busy days.</p>}
                {growth.pause_imports && <p>Historical imports are paused to reserve space for live work.</p>}
            </>}
            {data.database_bytes > data.database_budget_bytes && <p>Above the app budget by {mb(data.database_bytes - data.database_budget_bytes)}. Check the Supabase Usage dashboard for the billing quota.</p>}
            {data.metrics_fresh && data.wal_bytes != null && <p>PostgreSQL write-ahead log on disk uses {mb(data.wal_bytes)}. Supabase measures Logs Ingest separately.</p>}
            {!data.metrics_fresh && <p>Disk measurements are unavailable or stale. Recheck before starting a bulk import.</p>}
            {!data.maintenance_healthy && <p>Automatic cleanup has not completed recently. Check the database job before starting a bulk import.</p>}
            {!data.resource_metrics_fresh && <p>Memory and workload measurements are unavailable or stale. Historical imports require fresh measurements and sufficient capacity.</p>}
            {data.resource_pressure && <p>Historical imports are paused while the database recovers from {data.resource_pressure_reasons?.includes('low_memory') ? 'low available memory' : data.resource_pressure_reasons?.includes('high_swap') ? 'high swap use' : data.resource_pressure_reasons?.includes('load_spike') ? 'a recent workload spike' : data.resource_pressure_reasons?.includes('sustained_load') ? 'sustained heavy load' : 'recent resource pressure'}. They resume automatically after recovery.</p>}
            {!compact && data.resources?.memory_total_bytes && <p>Available memory: {mb(data.resources.memory_available_bytes)} of {mb(data.resources.memory_total_bytes)}. Five-minute load: {Number(data.resources.load_5m).toFixed(2)} across {data.resources.cpu_count} CPUs.</p>}
            {!compact && Number.isFinite(data.resources?.load_1m) && <p>One-minute load: {data.resources.load_1m.toFixed(2)}. Optional scans pause when this exceeds the CPU count, then resume after a recovery cooldown.</p>}
            {data.optional_work_paused && <p>Optional bulk syncs and enrichment are paused. Existing contacts, tags, knowledge and financial records are retained.</p>}
            {data.receipt_uploads_available === true && <p className="font-medium">CD and DD receipt uploads are available. A bulk data budget warning does not mean the disk is full.</p>}
            {data.receipt_uploads_available === false && <p className="font-medium">Receipt uploads are paused until sufficient free disk space can be confirmed.</p>}
            {!compact && <><p>Disk checked: {data.metrics_ok_at ? new Date(data.metrics_ok_at).toLocaleString('en-PH', { timeZone: 'Asia/Manila' }) + ' PHT' : 'Unavailable'}. Cleanup completed: {data.maintenance_at ? new Date(data.maintenance_at).toLocaleString('en-PH', { timeZone: 'Asia/Manila' }) + ' PHT' : 'Unavailable'}.</p><p className="text-xs text-slate-600">The disk figure includes space used by database files, WAL and system files. Completed events can move to private archives after seven days. The archive worker verifies both copies before retiring an inbox row and keeps its duplicate protection. Queued events stay in the inbox. Recheck reads the latest scheduled measurement.</p></>}
        </div>}
        {compact && <Link href="/dashboard/workspace?view=sync" className="mt-2 inline-block font-semibold underline">Open Collection health</Link>}
    </section>;
}
