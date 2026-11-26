/** A scenario for unfinished Closed Deals; never creates revenue or salary. */
const sum = (rows: any[], field: string) => rows.reduce((n, r) => n + Number(r[field] || 0), 0);
export const DEFAULT_PROJECTED_COMMISSION = 40;

export function estimateClosedDeals(row: any, rate = DEFAULT_PROJECTED_COMMISSION) {
    const validRate = typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 160 && Math.abs(rate * 100 - Math.round(rate * 100)) < 0.000001;
    const pendingValue = row.unpriced_deals ? null : row.known_pending_value_minor;
    const commission = pendingValue != null && Number.isSafeInteger(pendingValue) && validRate
        ? Number(BigInt(pendingValue) * BigInt(Math.round(rate * 100)) / BigInt(10000)) : null;
    const gross = pendingValue == null ? null : row.actual_gross_minor + pendingValue;
    const salary = row.actual_commission_minor == null || commission == null ? null : row.actual_commission_minor + commission;
    const blocker = row.unpriced_deals ? 'price_missing' : !validRate ? 'commission_assumption_missing' : row.financial_blocker;
    const net = !blocker && row.actual_net_minor != null && pendingValue != null && commission != null
        ? row.actual_net_minor + pendingValue - commission : null;
    return { ...row, assumed_commission_percent: validRate ? rate : null, pending_value_minor: pendingValue,
        estimated_pending_commission_minor: commission, projected_gross_minor: gross, projected_commission_minor: salary,
        projected_net_minor: net, additional_net_minor: net == null ? null : net - row.actual_net_minor, projection_blocker: blocker || null };
}

export function closedDealProjection(orders: any[], finance: any[]) {
    const unique = [...new Map(orders.map((o, i) => [o.order_key || o.id || i, o])).values()];
    // closed_date is the verified, eligible milestone. A stage or unpaid order
    // alone does not become a Closed Deal. Completed orders stay in actuals.
    const pending = unique.filter(o => o.closed_date && o.closed_at && !o.done_at && !o.done_date);
    const currencies = [...new Set<string>([...finance.map(f => f.currency), ...pending.map(o => o.currency)])].sort();
    return currencies.map(currency => {
        const f = finance.find(r => r.currency === currency), deals = pending.filter(o => o.currency === currency);
        const priced = deals.filter(o => Number.isSafeInteger(Number(o.total_minor)) && Number(o.total_minor) > 0);
        const paidKnown = priced.every(o => o.paid_minor != null && Number.isSafeInteger(Number(o.paid_minor)));
        return estimateClosedDeals({ currency, pending_deals: deals.length, unpriced_deals: deals.length - priced.length,
            known_pending_value_minor: sum(priced, 'total_minor'),
            remaining_to_collect_minor: priced.length === deals.length && paidKnown ? priced.reduce((n, o) => n + Math.max(0, Number(o.total_minor) - Number(o.paid_minor)), 0) : null,
            actual_gross_minor: f?.gross_minor ?? 0, actual_commission_minor: f?.salary_minor ?? null, actual_net_minor: f?.net_minor ?? null,
            ad_spend_minor: f?.ad_spend_minor ?? null, spend_usable: f?.spend_usable ?? false, spend_complete: f?.spend_complete ?? false,
            provisional: f?.provisional ?? false,
            financial_blocker: f?.financial_blocker === 'zero_spend' ? null : f?.financial_blocker || (f?.net_minor == null ? 'costs_missing' : null) });
    });
}
