import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DailySettings from './VeoDailySettings';
let view: ReactTestRenderer;
const saved = vi.fn(), context = { version: 0, target: 1, rate: 35, settings: null, history: [] };
const accounts = [{ id: 'self', role: 'manager', name: 'Manager' }, { id: 'member', role: 'member', name: 'Member' }, { id: 'owner', role: 'owner', name: 'Owner' }];
beforeEach(() => { saved.mockClear(); vi.stubGlobal('fetch', vi.fn(async () => Response.json(context))); });
afterEach(async () => { if (view) await act(async () => view.unmount()); vi.unstubAllGlobals(); });
async function mount() { await act(async () => { view = create(createElement(DailySettings, { accounts, actorId: 'self', onSaved: saved })); }); }
async function change(label: string, value: string) { await act(async () => view.root.findByProps({ 'aria-label': label }).props.onChange({ target: { value } })); }
async function submit() { await act(async () => view.root.findByType('form').props.onSubmit({ preventDefault() {} })); }
it('loads only on employee/date selection and excludes the supervisor’s own pay', async () => {
    await mount(); expect(fetch).not.toHaveBeenCalled();
    expect(view.root.findByType('select').findAllByType('option').map(o => o.props.value)).toEqual(['', 'member']);
    await change('Daily settings employee', 'member'); expect(fetch).toHaveBeenCalledOnce();
    await change('Daily settings date', '2026-11-20'); expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(vi.mocked(fetch).mock.calls[1][0])).toContain('date=2026-11-20');
});
it('keeps a stable request reference after an uncertain save and sends explicit zero overrides', async () => {
    await mount(); await change('Daily settings employee', 'member'); await change('Daily quota', '0'); await change('Daily commission percentage', '0'); await change('Daily settings reason', 'Excused daily work');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: 'Save could not be confirmed' }, { status: 503 })); await submit(); expect(saved).not.toHaveBeenCalled();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...context, version: 1 })); await submit(); expect(saved).toHaveBeenCalledOnce();
    const writes = vi.mocked(fetch).mock.calls.filter(([,o]) => o?.method === 'POST').map(([,o]) => JSON.parse(String(o?.body)));
    expect(writes[0]).toMatchObject({ worker_id: 'member', quota: 0, percent: 0, expected_version: 0 }); expect(writes[0].request_id).toBe(writes[1].request_id);
});
it('clears overrides explicitly and reloads the saved version after a conflict', async () => {
    await mount(); await change('Daily settings employee', 'member'); await change('Daily settings reason', 'Restore standard rules');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: 'Daily settings changed. Reload before saving' }, { status: 409 })); await submit();
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body)); expect(body).toMatchObject({ quota: null, percent: null }); expect(saved).not.toHaveBeenCalled();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...context, version: 3, settings: { quota: 8, percent: 50 } }));
    await act(async () => view.root.findAllByType('button')[0].props.onClick());
    expect(view.root.findByProps({ 'aria-label': 'Daily quota' }).props.value).toBe('8');
    expect(view.root.findByProps({ 'aria-label': 'Daily commission percentage' }).props.value).toBe('50');
});
