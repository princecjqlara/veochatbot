import { expect, it } from 'vitest';
import { closedDealProjection, estimateClosedDeals } from '../veo-calendar-projection';
import { buildVeoCalendar, veoCalendarShade } from '../veo-calendar-analytics';
const finance = [{ currency: 'PHP', gross_minor: 10000, salary_minor: 3500, net_minor: 4500, ad_spend_minor: 2000, spend_usable: true, spend_complete: true, financial_blocker: null }];
const pending = { order_key: 'pending', currency: 'PHP', total_minor: 10000, paid_minor: 3000, closed_date: '2026-11-03', closed_at: '2026-11-03T01:00:00Z', done_at: null, done_date: null };
it('adds full pending order value once, preserving actual completed revenue and commission', () => {
    const completed = { ...pending, order_key: 'done', done_at: '2026-11-05T01:00:00Z', done_date: '2026-11-05' };
    const before = JSON.stringify([pending, completed, finance]);
    expect(closedDealProjection([pending, pending, completed], finance)[0]).toMatchObject({ pending_deals: 1, pending_value_minor: 10000, remaining_to_collect_minor: 7000,
        actual_net_minor: 4500, projected_gross_minor: 20000, projected_commission_minor: 7500, estimated_pending_commission_minor: 4000, projected_net_minor: 10500, additional_net_minor: 6000 });
    expect(JSON.stringify([pending, completed, finance])).toBe(before);
});
it('does not model unclosed orders, stage labels or already completed orders as future profit', () => {
    expect(closedDealProjection([{ ...pending, closed_date: null }, { ...pending, order_key: 'done', done_at: '2026-11-04T00:00:00Z' }], finance)[0]).toMatchObject({ pending_deals: 0, projected_net_minor: 4500, additional_net_minor: 0 });
});
it('refuses to turn unpriced Closed Deals into zero-value projected revenue', () => {
    const row = closedDealProjection([pending, { ...pending, order_key: 'unlinked', total_minor: 0 }], finance)[0];
    expect(row).toMatchObject({ pending_deals: 2, unpriced_deals: 1, known_pending_value_minor: 10000, pending_value_minor: null, remaining_to_collect_minor: null, projected_net_minor: null, projection_blocker: 'price_missing' });
});
it.each(['spend_missing', 'salary_missing', 'currency_mismatch'])('keeps net unavailable when %s prevents a complete actual baseline', blocker => {
    expect(closedDealProjection([pending], [{ ...finance[0], net_minor: null, financial_blocker: blocker }])[0]).toMatchObject({ projected_net_minor: null, additional_net_minor: null, projection_blocker: blocker });
});
it('separates currencies and does not add previously received deposits a second time', () => {
    const rows = closedDealProjection([pending, { ...pending, order_key: 'usd', currency: 'USD', total_minor: 2000, paid_minor: 500 }], [...finance, { ...finance[0], currency: 'USD', gross_minor: 0, salary_minor: 0, ad_spend_minor: 100, net_minor: -100 }]);
    expect(rows.map(r => [r.currency, r.projected_net_minor, r.remaining_to_collect_minor])).toEqual([['PHP', 10500, 7000], ['USD', 1100, 1500]]);
});
it('preserves refunds in actuals and estimates only the remaining unfinished order at its recorded price', () => {
    expect(closedDealProjection([{ ...pending, paid_minor: 1000 }], [{ ...finance[0], gross_minor: 9000, net_minor: 3500 }])[0]).toMatchObject({ actual_gross_minor: 9000, actual_net_minor: 3500, remaining_to_collect_minor: 9000, projected_gross_minor: 19000, projected_net_minor: 9500 });
});
it('supports zero, decimal and above-100 all-in commission assumptions without changing actuals', () => {
    const row = closedDealProjection([pending], finance)[0];
    expect(estimateClosedDeals(row, 0)).toMatchObject({ actual_net_minor: 4500, projected_net_minor: 14500 });
    expect(estimateClosedDeals(row, 1.15)).toMatchObject({ estimated_pending_commission_minor: 115, projected_net_minor: 14385 });
    expect(estimateClosedDeals(row, 160)).toMatchObject({ projected_net_minor: -1500 });
    for (const rate of [NaN, -1, 161, 40.123]) expect(estimateClosedDeals(row, rate).projected_net_minor).toBeNull();
});
it('does not invent an outstanding balance when recorded payments are unknown', () => {
    expect(closedDealProjection([{ ...pending, paid_minor: null }], finance)[0]).toMatchObject({ remaining_to_collect_minor: null, projected_net_minor: 10500 });
});
it('preserves profitable zero-spend estimates while leaving ad-return shading neutral', () => {
    const row = closedDealProjection([pending], [{ ...finance[0], ad_spend_minor: 0, net_minor: 6500, financial_blocker: 'zero_spend' }])[0];
    expect(row.projected_net_minor).toBe(12500);
    expect(veoCalendarShade({ cohort_closed_deal_projection: [row] }, 'cohort_projected_net', 'PHP')).toBe(0);
});
it('attributes inquiry projections to acquisition dates and daily projections to close dates', () => {
    const input = { as_of: '2026-11-14T08:00:00Z', scope: { role: 'owner', launch_at: '2026-11-01T00:00:00Z' }, pages: [{ id: 'page' }],
        leads: [{ id: 'client', page_id: 'page', inquiry_at: '2026-11-01T01:00:00Z', stage: 'qualified' }],
        orders: [{ ...pending, contact_id: 'client', page_id: 'page' }], cash: [{ contact_id: 'client', currency: 'PHP', amount_minor: 3000, paid_day: '2026-11-03' }],
        spend: [{ page_id: 'page', currency: 'PHP', spend_date: '2026-11-01', amount_minor: 2000, complete: true }, { page_id: 'page', currency: 'PHP', spend_date: '2026-11-03', amount_minor: 1000, complete: true }],
        selected_clients: [], messages: [], message_coverage: [], page_plans: [], team_plans: [], employees: [] };
    const report = buildVeoCalendar(input, {}, '2026-11', '2026-11-01');
    expect(report.selected.cohort.closed_deal_projection[0]).toMatchObject({ pending_deals: 1, projected_net_minor: 4000, actual_net_minor: -2000 });
    const closed = report.days.find(d => d.work_date === '2026-11-03')!;
    expect(closed.closed_deal_projection[0]).toMatchObject({ pending_deals: 1, projected_net_minor: 5000 });
    expect(veoCalendarShade(report.selected, 'cohort_projected_net', 'PHP', 50)).toBe(3000);
    expect(veoCalendarShade(closed, 'projected_net', 'PHP')).toBe(5000);
    expect(veoCalendarShade(closed, 'projected_net', 'USD')).toBeNull();
    expect(veoCalendarShade({ ...closed, future: true }, 'projected_net', 'PHP')).toBeNull();
});
