'use client';
import { useEffect, useRef, useState } from 'react';

const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
export default function VeoDailySettings({ accounts, actorId, onSaved }: { accounts: any[]; actorId: string; onSaved?: () => void }) {
    const workers = accounts.filter(a => ['member', 'manager'].includes(a.role) && (a.id || a.user_id) !== actorId);
    const [worker, setWorker] = useState(''), [day, setDay] = useState(today), [reload, setReload] = useState(0);
    const [data, setData] = useState<any>(null), [quota, setQuota] = useState(''), [percent, setPercent] = useState(''), [reason, setReason] = useState('');
    const [busy, setBusy] = useState(false), [loading, setLoading] = useState(false), [message, setMessage] = useState('');
    const pending = useRef<{ payload: string; id: string } | null>(null);
    useEffect(() => {
        setData(null); setMessage(''); pending.current = null;
        if (!worker || !day) { setLoading(false); return; }
        const controller = new AbortController(); setLoading(true);
        fetch('/api/workspace/daily-settings?' + new URLSearchParams({ worker_id: worker, date: day }), { cache: 'no-store', signal: controller.signal }).then(async r => {
            const b = await r.json(); if (!r.ok) throw Error(b.error);
            if (controller.signal.aborted) return;
            setData(b); setQuota(b.settings?.quota == null ? '' : String(b.settings.quota)); setPercent(b.settings?.percent == null ? '' : String(b.settings.percent)); setReason('');
        }).catch(e => { if (!controller.signal.aborted) setMessage(e.message); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
    }, [worker, day, reload]);
    return <details className="rounded border bg-white p-4">
        <summary className="cursor-pointer font-semibold">Daily quota and commission</summary>
        <p className="my-2 text-sm">Choose an employee and a Philippine date. The quota applies to both Closed and Done Deals. The percentage replaces that date’s base commission; deal incentives remain additional.</p>
        <div className="flex flex-wrap gap-3">
            <label className="text-sm">Employee<select aria-label="Daily settings employee" className="ml-2 rounded border p-2" value={worker} disabled={busy} onChange={e => setWorker(e.target.value)}><option value="">Choose an employee</option>{workers.map(a => <option key={a.id || a.user_id} value={a.id || a.user_id}>{a.name}{a.active === false ? ' (archived)' : ''}</option>)}</select></label>
            <label className="text-sm">Philippine date<input aria-label="Daily settings date" className="ml-2 rounded border p-2" type="date" required value={day} disabled={busy} onChange={e => setDay(e.target.value)} /></label>
            <button type="button" disabled={busy || loading || !worker || !day} onClick={() => setReload(n => n + 1)} className="rounded border px-3 py-2 text-sm disabled:opacity-40">Reload settings</button>
        </div>
        {loading && <p role="status" className="mt-2 text-sm">Loading daily settings…</p>}
        {data && <form className="mt-3 space-y-3" onSubmit={async e => {
            e.preventDefault(); setBusy(true); setMessage('');
            const body = { worker_id: worker, date: day, quota: quota === '' ? null : Number(quota), percent: percent === '' ? null : Number(percent), reason, expected_version: data.version };
            const payload = JSON.stringify(body);
            if (pending.current?.payload !== payload) pending.current = { payload, id: crypto.randomUUID() };
            try {
                const r = await fetch('/api/workspace/daily-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, request_id: pending.current.id }) }), b = await r.json();
                if (!r.ok) throw Error(b.error);
                setData(b); setReason(''); pending.current = null;
                setMessage('Saved for ' + day + '. Salary reports use these settings. Completed payroll corrections are queued as adjustments. Use Refresh in the calendar to update its hourly snapshot.'); onSaved?.();
            } catch (e: any) { setMessage(e.message || 'The save could not be confirmed. Reload settings before retrying.'); } finally { setBusy(false); }
        }}>
            <p className="text-sm">{data.target == null ? 'Automatic quota awaits a recorded plan.' : `Qualification target: ${data.target} Closed and Done Deals.`} Base commission: {data.rate}%{data.settings?.percent == null ? ' under normal rules; quota qualification remains provisional until the day ends.' : ' for this date.'}</p>
            <label className="block text-sm">Daily quota<input aria-label="Daily quota" className="ml-2 rounded border p-2" type="number" min="0" max="10000" step="1" placeholder="Automatic" value={quota} disabled={busy} onChange={e => setQuota(e.target.value)} /></label>
            <label className="block text-sm">Base commission (%)<input aria-label="Daily commission percentage" className="ml-2 rounded border p-2" type="number" min="0" max="100" step="1" placeholder="Normal rules" value={percent} disabled={busy} onChange={e => setPercent(e.target.value)} /></label>
            <p className="text-xs text-slate-600">Leave a field blank to use its normal rules. Enter 0% for zero base commission. A zero quota still requires one verified Closed and Done Deal for automatic 40% qualification. Changes affect only the selected date, from employment start up to 31 days ahead. Your own settings can be changed by your supervisor.</p>
            <label className="block text-sm">Reason<textarea aria-label="Daily settings reason" required minLength={3} maxLength={500} value={reason} disabled={busy} onChange={e => setReason(e.target.value)} className="block w-full rounded border p-2" /></label>
            <button disabled={busy || reason.trim().length < 3} className="rounded bg-indigo-700 px-3 py-2 text-sm text-white disabled:opacity-40">{busy ? 'Saving…' : 'Save daily settings'}</button>
            {!!data.history?.length && <details className="text-sm"><summary className="cursor-pointer">Recent changes for this date</summary><ul className="mt-2 space-y-2">{data.history.map((h: any, i: number) => <li key={i}>{new Date(h.created_at).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })} · {h.changed_by}: quota {h.after_value.quota ?? 'automatic'}, commission {h.after_value.percent == null ? 'normal rules' : h.after_value.percent + '%'} · {h.reason}</li>)}</ul></details>}
        </form>}
        {message && <p role="status" className="mt-2 text-sm">{message}</p>}
    </details>;
}
