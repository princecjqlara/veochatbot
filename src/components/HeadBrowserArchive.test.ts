import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import HeadBrowserArchive from './HeadBrowserArchive';

const store = vi.hoisted(() => ({ pending: vi.fn(), read: vi.fn(), acknowledge: vi.fn() }));
vi.mock('@/lib/head-browser-store', () => ({
    pendingBrowserArchive: store.pending, readCalendarPackets: store.read,
    acknowledgeBrowserArchive: store.acknowledge, saveBrowserArchive: vi.fn()
}));

let view: ReactTestRenderer;
afterEach(async () => {
    if (view) await act(async () => view.unmount());
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetAllMocks();
});

it('does not poll or acknowledge a pending packet by default and keeps calendar downloads available', async () => {
    vi.stubEnv('NEXT_PUBLIC_VEO_BROWSER_EVENT_ARCHIVE_ENABLED', undefined);
    vi.stubEnv('NEXT_PUBLIC_VEO_CALENDAR_ARCHIVE_ENABLED', undefined);
    vi.stubGlobal('navigator', { onLine: true });
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    vi.useFakeTimers();
    await act(async () => {
        view = create(createElement('div', {},
            createElement(HeadBrowserArchive, { actor: 'owner' }),
            createElement(HeadBrowserArchive, { actor: 'owner', calendar: true })));
    });
    await act(async () => vi.advanceTimersByTimeAsync(300000).then(() => undefined));
    expect(store.pending).not.toHaveBeenCalled();
    expect(store.acknowledge).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () => view.root.findByType('button').props.onClick());
    expect(store.read).toHaveBeenCalledWith('owner', expect.any(Function));
});

it('stops polling if the server pauses transfers and preserves unacknowledged data', async () => {
    vi.stubEnv('NEXT_PUBLIC_VEO_BROWSER_EVENT_ARCHIVE_ENABLED', 'true');
    vi.stubGlobal('navigator', { onLine: true });
    store.pending.mockResolvedValue({ id: 'pending-id', bytes: new ArrayBuffer(20) });
    const fetcher = vi.fn(async () => Response.json({ skipped: 'disabled' }));
    vi.stubGlobal('fetch', fetcher);
    vi.useFakeTimers();
    await act(async () => { view = create(createElement(HeadBrowserArchive, { actor: 'owner' })); });
    await act(async () => vi.advanceTimersByTimeAsync(300000).then(() => undefined));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(store.acknowledge).not.toHaveBeenCalled();
});
