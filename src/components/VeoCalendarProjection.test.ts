import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('next/link', () => ({ default: ({ children }: any) => children }));
vi.mock('./VeoAdsConnection', () => ({ default: () => null }));
import Calendar from './VeoWorkCalendar';
import Projection from './VeoCalendarProjection';
import { closedDealProjection } from '@/lib/veo-calendar-projection';
import { buildVeoCalendar } from '@/lib/veo-calendar-analytics';
let view: ReactTestRenderer;
const text = (v: any): string => Array.isArray(v) ? v.map(text).join('') : typeof v === 'string' || typeof v === 'number' ? String(v) : (v?.children || []).map(text).join('');
afterEach(async () => { if (view) await act(async () => view.unmount()); vi.unstubAllGlobals(); vi.useRealTimers(); });
it('switches projected shading between both bases and changes its rate without additional fetches', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-14T08:00:00Z'));
    const input = { as_of: '2026-11-14T08:00:00Z', scope: { role: 'owner', launch_at: '2026-11-01T00:00:00Z' }, pages: [{ id: 'page', name: 'Page' }],
        leads: [{ id: 'client', page_id: 'page', inquiry_at: '2026-11-01T01:00:00Z', stage: 'qualified' }],
        orders: [{ order_key: 'pending', contact_id: 'client', page_id: 'page', currency: 'PHP', total_minor: 100000, paid_minor: 20000, closed_date: '2026-11-14', closed_at: '2026-11-14T01:00:00Z', done_at: null, done_date: null }],
        cash: [], spend: [{ page_id: 'page', currency: 'PHP', spend_date: '2026-11-01', amount_minor: 10000, complete: true }, { page_id: 'page', currency: 'PHP', spend_date: '2026-11-14', amount_minor: 5000, complete: true }],
        selected_clients: [], messages: [], message_coverage: [], page_plans: [], team_plans: [], employees: [] };
    const report = buildVeoCalendar(input, {}, '2026-11', '2026-11-14'), fetcher = vi.fn(async () => Response.json(report)); vi.stubGlobal('fetch', fetcher);
    await act(async () => { view = create(createElement(Calendar, { scope: input.scope, pages: input.pages })); }); const reads = fetcher.mock.calls.length;
    const actual = view.root.findByProps({ 'aria-label': 'Work date 2026-11-01' });
    expect(text(actual)).toContain('Projected net (PHP)'); expect(actual.props.style.borderColor).toBe('#15803d'); expect(actual.props.style.backgroundColor).toContain('hsl(0 ');
    await act(async () => view.root.findByProps({ 'aria-label': 'Calendar shading' }).props.onChange({ target: { value: 'projected_net' } }));
    const acquired = view.root.findByProps({ 'aria-label': 'Work date 2026-11-01' }); expect(text(acquired)).toContain('Projected net (PHP)'); expect(text(acquired)).toContain('500.00'); expect(acquired.props.style.backgroundColor).toContain('hsl(140 ');
    await act(async () => view.root.findAllByType('button').find(b => text(b) === 'Daily performance')!.props.onClick());
    const daily = view.root.findByProps({ 'aria-label': 'Work date 2026-11-14' }); expect(text(daily)).toContain('550.00');
    const summary = view.root.findByProps({ 'aria-label': 'Closed Deal profit projection' }); expect(text(summary)).toContain('1 unfinished CD'); expect(text(summary)).toContain('800.00');
    await act(async () => view.root.findByProps({ 'aria-label': 'Projected commission percentage' }).props.onChange({ target: { value: '50' } }));
    expect(text(view.root.findByProps({ 'aria-label': 'Work date 2026-11-14' }))).toContain('450.00'); expect(fetcher.mock.calls.length).toBe(reads);
    await act(async () => view.root.findByProps({ 'aria-label': 'Calendar shading' }).props.onChange({ target: { value: 'cohort_net' } }));
    const actualDaily = view.root.findByProps({ 'aria-label': 'Work date 2026-11-14' });
    expect(text(actualDaily)).toContain('Projected net (PHP)'); expect(actualDaily.props.style.borderColor).toBe('#15803d'); expect(actualDaily.props.style.backgroundColor).toContain('hsl(0 '); expect(fetcher.mock.calls.length).toBe(reads);
    await act(async () => view.root.findAllByType('button').find(b => text(b) === 'Inquiry-date results')!.props.onClick());
    const actualInquiry = view.root.findByProps({ 'aria-label': 'Work date 2026-11-01' });
    expect(text(actualInquiry)).toContain('Projected net (PHP)'); expect(actualInquiry.props.style.borderColor).toBe('#15803d'); expect(actualInquiry.props.style.backgroundColor).toContain('hsl(0 '); expect(fetcher.mock.calls.length).toBe(reads);
});
it('shows missing prices and blank rate assumptions as unavailable instead of a zero profit', async () => {
    const rows = closedDealProjection([{ order_key: 'unlinked', currency: 'PHP', total_minor: 0, closed_date: '2026-11-14', closed_at: '2026-11-14T00:00:00Z' }], [{ currency: 'PHP', gross_minor: 0, salary_minor: 0, net_minor: -100, ad_spend_minor: 100, spend_complete: true }]);
    await act(async () => { view = create(createElement(Projection, { rows, date: '2026-11-14', inquiry: true, rate: '40', onRateChange: vi.fn() })); });
    expect(text(view.toJSON())).toContain('1 Closed Deal needs a recorded order price'); expect(text(view.toJSON())).toContain('Unavailable');
    const priced = [{ ...rows[0], unpriced_deals: 0, known_pending_value_minor: 10000 }];
    await act(async () => view.update(createElement(Projection, { rows: priced, date: '2026-11-14', inquiry: false, rate: '', onRateChange: vi.fn() })));
    expect(text(view.toJSON())).toContain('Enter an estimated commission'); expect(text(view.toJSON())).not.toContain('NaN');
});
