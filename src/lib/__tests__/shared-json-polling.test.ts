import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSharedJsonPolling, type SharedPollingSubscription } from '../shared-json-polling';

let subscribe: ReturnType<typeof createSharedJsonPolling>;
let subscriptions: SharedPollingSubscription[];
beforeEach(() => { vi.useFakeTimers();subscribe = createSharedJsonPolling();subscriptions = []; });
afterEach(() => { subscriptions.forEach(s => s.stop());vi.useRealTimers(); });
function watch(scope: string, resource: string, load: (signal: AbortSignal) => Promise<any>, extra: Record<string, any> = {}, options: Record<string, any> = {}) {
    const listener = { load, onData: vi.fn(), onError: vi.fn(), ...extra };
    const subscription = subscribe(scope, resource, listener, { intervalMs: 1000, immediate: true, ...options });
    subscriptions.push(subscription);
    return { ...listener, ...subscription };
}

it('makes one request per tick for ten matching consumers and delivers to every view', async () => {
    const load = vi.fn().mockResolvedValue({ total: 12 });
    const consumers = Array.from({ length: 10 }, () => watch('owner:role:owner', '/same?filter=one', load));
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledOnce();consumers.forEach(c => expect(c.onData).toHaveBeenCalledWith({ total: 12 }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(2);consumers.forEach(c => expect(c.onData).toHaveBeenCalledTimes(2));
    expect(vi.getTimerCount()).toBe(1);
    consumers.forEach(c => c.stop());expect(vi.getTimerCount()).toBe(0);
});

it('never shares different users, permission contexts, filters or refresh cadences', async () => {
    const load = vi.fn().mockResolvedValue({ total: 1 });
    watch('owner:owner', '/same?page=1', load);
    watch('other:owner', '/same?page=1', load);
    watch('owner:member', '/same?page=1', load);
    watch('owner:owner', '/same?page=2', load);
    watch('owner:owner', '/same?page=1', load, {}, { intervalMs: 2000 });
    await vi.advanceTimersByTimeAsync(0);expect(load).toHaveBeenCalledTimes(5);
});

it('gives each consumer an independent snapshot and forgets data after the last leaves', async () => {
    const load = vi.fn().mockResolvedValue({ nested: { total: 12 } });
    const first = watch('user', '/same', load, { onData: (data: any) => { data.nested.total = 999; } });
    const second = watch('user', '/same', load);
    await vi.advanceTimersByTimeAsync(0);
    expect(second.onData).toHaveBeenLastCalledWith({ nested: { total: 12 } });
    const late = watch('user', '/same', load);
    expect(late.onData).toHaveBeenCalledWith({ nested: { total: 12 } });expect(load).toHaveBeenCalledOnce();
    first.stop();second.stop();late.stop();
    const fresh = watch('user', '/same', load);
    expect(fresh.onData).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(0);expect(load).toHaveBeenCalledTimes(2);
});

it('keeps a pending read alive for remaining subscribers and aborts when all leave', async () => {
    let finish!: (data: unknown) => void;
    const load = vi.fn((_signal: AbortSignal) => new Promise(resolve => { finish = resolve; }));
    const first = watch('user', '/same', load), second = watch('user', '/same', load);
    first.stop();expect(load.mock.calls[0][0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(10000);expect(load).toHaveBeenCalledOnce();
    second.stop();expect(load.mock.calls[0][0].aborted).toBe(true);
    finish({ total: 1 });await vi.advanceTimersByTimeAsync(0);
    expect(first.onData).not.toHaveBeenCalled();expect(second.onData).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
});

it('uses a remaining subscriber to load subsequent ticks after the original view leaves', async () => {
    const firstLoad = vi.fn().mockResolvedValue({ from: 'first' }), nextLoad = vi.fn().mockResolvedValue({ from: 'second' });
    const first = watch('user', '/same', firstLoad), second = watch('user', '/same', nextLoad);
    await vi.advanceTimersByTimeAsync(0);first.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(firstLoad).toHaveBeenCalledOnce();expect(nextLoad).toHaveBeenCalledOnce();expect(second.onData).toHaveBeenLastCalledWith({ from: 'second' });
});

it('coalesces manual rechecks instead of issuing one request per button', async () => {
    const load = vi.fn().mockResolvedValue({ total: 1 });
    const consumers = Array.from({ length: 10 }, () => watch('user', '/same', load));
    await vi.advanceTimersByTimeAsync(0);consumers.forEach(c => c.refresh());
    await vi.advanceTimersByTimeAsync(0);expect(load).toHaveBeenCalledTimes(2);
});

it('does not let new subscribers or manual refreshes bypass shared Retry-After', async () => {
    const load = vi.fn().mockRejectedValueOnce(Object.assign(Error('Busy'), { retryAfterMs: 60000 })).mockResolvedValue({ total: 1 });
    const first = watch('user', '/same', load);
    await vi.advanceTimersByTimeAsync(0);expect(first.onError).toHaveBeenCalledOnce();
    for (let i = 0; i < 5; i++) watch('user', '/same', load).refresh();
    await vi.advanceTimersByTimeAsync(59999);expect(load).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);expect(load).toHaveBeenCalledTimes(2);
});

it('preserves ordinary failure backoff when another matching view opens', async () => {
    const load = vi.fn().mockRejectedValueOnce(Error('Busy')).mockResolvedValue({ total: 1 });
    watch('user', '/same', load);await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i++) watch('user', '/same', load).refresh();
    await vi.advanceTimersByTimeAsync(1999);expect(load).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);expect(load).toHaveBeenCalledTimes(2);
});

it('discards a read started before a save and schedules one fresh read for all consumers', async () => {
    let finish!: (data: unknown) => void;
    const load = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue({ stage: 'qualified' });
    const first = watch('user', '/same', load), second = watch('user', '/same', load);
    first.invalidate();second.invalidate();finish({ stage: 'old' });
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    expect(first.onData).toHaveBeenCalledOnce();expect(first.onData).toHaveBeenCalledWith({ stage: 'qualified' });
    expect(second.onData).toHaveBeenCalledOnce();expect(second.onData).toHaveBeenCalledWith({ stage: 'qualified' });
});

it('pauses every shared consumer while hidden and performs one overdue read on return', async () => {
    const listeners = new Map<string, () => void>();
    const visibility = { hidden: false, addEventListener: vi.fn((name, callback) => listeners.set(name, callback)), removeEventListener: vi.fn() };
    const load = vi.fn().mockResolvedValue({ total: 1 });
    watch('user', '/same', load, {}, { visibility });watch('user', '/same', load, {}, { visibility });
    await vi.advanceTimersByTimeAsync(0);visibility.hidden = true;listeners.get('visibilitychange')!();
    await vi.advanceTimersByTimeAsync(10000);expect(load).toHaveBeenCalledOnce();
    visibility.hidden = false;listeners.get('visibilitychange')!();
    await vi.advanceTimersByTimeAsync(0);expect(load).toHaveBeenCalledTimes(2);
});

it('does not let a broken consumer prevent another view receiving its result', async () => {
    const load = vi.fn().mockResolvedValue({ total: 1 });
    const broken = watch('user', '/same', load, { onData: () => { throw Error('view failed'); } });
    const good = watch('user', '/same', load);
    await vi.advanceTimersByTimeAsync(0);expect(broken.onError).toHaveBeenCalledOnce();expect(good.onData).toHaveBeenCalledWith({ total: 1 });
    await vi.advanceTimersByTimeAsync(1000);expect(load).toHaveBeenCalledTimes(2);
});
