'use client';
import { estimateClosedDeals } from '@/lib/veo-calendar-projection';
const money = (n: number | null, currency: string) => n == null ? 'Unavailable' : new Intl.NumberFormat('en-PH', { style: 'currency', currency }).format(n / 100);
export const projectionRate = (value: string) => value.trim() === '' ? NaN : Number(value);
const profitColor = (net: number | null) => net == null ? '#94a3b8' : net > 0 ? '#15803d' : net < 0 ? '#b91c1c' : '#64748b';
export function projectedProfitOutline(rows: any[] | undefined, currency: string, rate: string) {
    const row = rows?.find(f => f.currency === currency);
    return row ? { borderColor: profitColor(estimateClosedDeals(row, projectionRate(rate)).projected_net_minor), borderWidth: 2 } : {};
}
export function projectionMessage(row: any) {
    if (row.projection_blocker === 'price_missing') return `${row.unpriced_deals} Closed Deal${row.unpriced_deals === 1 ? ' needs' : 's need'} a recorded order price.`;
    if (row.projection_blocker === 'commission_assumption_missing') return 'Enter an estimated commission from 0% to 160%.';
    if (row.projection_blocker === 'currency_mismatch') return 'Currency coverage is incomplete; a combined net estimate is unavailable.';
    if (row.projection_blocker === 'spend_missing') return 'Ad costs are incomplete for this date.';
    if (row.projection_blocker === 'salary_missing') return 'Recorded commission is incomplete for completed deals.';
    if (row.projected_net_minor == null) return 'Complete ad costs and recorded commission are needed for a net estimate.';
    return '';
}
export function ProjectedCalendarTile({ rows = [], rate }: { rows?: any[]; rate: string }) {
    return <>{rows.map(raw => { const f = estimateClosedDeals(raw, projectionRate(rate)); return <div key={f.currency} className="mt-1 min-w-0 break-words rounded border-2 bg-white/90 p-1 text-[10px] text-slate-900" style={{ borderColor: profitColor(f.projected_net_minor) }}>
        <strong className="block">Projected net ({f.currency}): {money(f.projected_net_minor, f.currency)}</strong><span>{f.pending_deals} unfinished CD</span>
        {projectionMessage(f) && <span className="block">{projectionMessage(f)}</span>}
    </div>; })}</>;
}
export default function VeoCalendarProjection({ rows, date, inquiry, rate, onRateChange }: { rows?: any[]; date: string; inquiry: boolean; rate: string; onRateChange: (value: string) => void }) {
    return <section aria-label="Closed Deal profit projection" className="rounded-lg border border-indigo-200 bg-indigo-50 p-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold">Projected net if all CD become DD</h3><label className="text-xs">Estimated commission on unfinished deals (%)<input aria-label="Projected commission percentage" className="ml-2 w-20 rounded border bg-white p-1" type="number" min="0" max="160" step="0.01" required value={rate} onChange={e => onRateChange(e.target.value)} /></label></div>
        <p className="text-xs">{inquiry ? `Clients who first inquired on ${date}, including later outcomes.` : `Actual results on ${date}, plus unfinished CD closed on that date.`} Assumes every unfinished Closed Deal is paid in full.</p>
        {rows?.map(raw => { const f = estimateClosedDeals(raw, projectionRate(rate)); return <div key={f.currency} className="rounded border bg-white p-2">
            <div className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-3"><p className="rounded border border-slate-200 p-2">Actual net ({f.currency})<strong className="block">{money(f.actual_net_minor, f.currency)}</strong></p><p className="rounded border-2 p-2" style={{ borderColor: profitColor(f.projected_net_minor) }}>Projected net ({f.currency})<strong className="block text-indigo-900">{money(f.projected_net_minor, f.currency)}</strong></p><p className="rounded border border-slate-200 p-2">Change if completed<strong className="block">{money(f.additional_net_minor, f.currency)}</strong></p></div>
            <p className="mt-1 text-xs">{f.pending_deals} unfinished CD · full order value {money(f.pending_value_minor, f.currency)} · still to collect {money(f.remaining_to_collect_minor, f.currency)} · estimated extra commission {money(f.estimated_pending_commission_minor, f.currency)}.</p>
            {projectionMessage(f) && <p role="status" className="mt-1 text-xs text-amber-800">{projectionMessage(f)}</p>}
        </div>; })}
        {!rows?.length && <p className="text-xs">Refresh the report to load this projection.</p>}
        <details className="text-xs"><summary className="cursor-pointer">Projection assumptions</summary><p className="mt-1">Completed deals keep their actual commissions. The estimate applies to the full price of unfinished orders, including deposits already received. Set the total commission assumption to include expected daily overrides and incentives. Existing ad spend is charged once. Future ads, other expenses and taxes are excluded. This scenario does not record sales, change payroll, or predict when clients will pay.</p></details>
    </section>;
}
