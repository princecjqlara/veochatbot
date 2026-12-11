import React from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import VeoContactDemographics from './VeoContactDemographics';
afterEach(() => { vi.useRealTimers();vi.unstubAllGlobals(); });
it('ignores a late demographic response for the previous contact', async () => {
    let oldReply: any; const old = new Promise(resolve => { oldReply = resolve; });
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(old).mockResolvedValue({ ok: true, json: async () => ({ contact_id: 'new', fields: [{ key: 'city', group: 'Location', label: 'City', value: 'Cebu', source: 'manual' }] }) }));
    let tree: any; await act(async () => { tree = create(React.createElement(VeoContactDemographics, { contactId: 'old' })); });
    await act(async () => { tree.update(React.createElement(VeoContactDemographics, { contactId: 'new' })); });
    await act(async () => { oldReply({ ok: true, json: async () => ({ contact_id: 'old', fields: [{ key: 'city', group: 'Location', label: 'City', value: 'Manila', source: 'ai' }] }) }); });
    expect(tree.root.findByProps({ 'aria-label': 'City' }).props.value).toBe('Cebu'); tree.unmount();
});
it('pauses queued-analysis polls in hidden tabs, honors Retry-After, and stops after completion', async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, () => void>();
    const document = { hidden: false, addEventListener: vi.fn((key, handler) => listeners.set(key, handler)), removeEventListener: vi.fn() };
    vi.stubGlobal('document', document);
    const queued = { fields: [], analysis: { status: 'queued' } };
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(queued)))
        .mockResolvedValueOnce(new Response('{"error":"Busy"}', { status: 503, headers: { 'Retry-After': '60' } }))
        .mockResolvedValue(new Response('{"fields":[],"analysis":{"status":"ready"}}'));
    vi.stubGlobal('fetch', fetcher);
    let tree: any; await act(async () => { tree = create(React.createElement(VeoContactDemographics, { contactId: 'contact' })); });
    document.hidden = true;listeners.get('visibilitychange')!();
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });expect(fetcher).toHaveBeenCalledOnce();
    await act(async () => { document.hidden = false;listeners.get('visibilitychange')!(); });expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(59999); });expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });expect(fetcher).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(120000); });expect(fetcher).toHaveBeenCalledTimes(3);
    await act(async () => tree.unmount());
});
