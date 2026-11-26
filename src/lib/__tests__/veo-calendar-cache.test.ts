import { expect, it, vi } from 'vitest';
import { CALENDAR_REFRESH_MS, createCalendarCache } from '../veo-calendar-cache';
it('coalesces overlapping reads, expires results and separates authorization scopes', async () => {
    let clock = 0, finish!: (v: string) => void;
    const cache = createCalendarCache<string>(30, 2, () => clock);
    const loader = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const one = cache('owner:pages', loader), duplicate = cache('owner:pages', loader, true);
    expect(loader).toHaveBeenCalledTimes(1); finish('result'); expect(await one).toBe('result'); expect(await duplicate).toBe('result');
    expect(await cache('owner:pages', async () => 'wrong')).toBe('result');
    expect(await cache('leader:pages', async () => 'other scope')).toBe('other scope');
    clock = 31; expect(await cache('owner:pages', async () => 'fresh')).toBe('fresh');
    expect(await cache('owner:pages', async () => 'refresh', true)).toBe('refresh');
});
it('retains a large hourly report with a bounded total cache and evicts the least recently used scope', async () => {
    let clock = 0;
    const cache = createCalendarCache<string>(CALENDAR_REFRESH_MS, 12, () => clock, { maxEntryBytes: 30, maxBytes: 40 });
    const a = vi.fn(async () => 'a'.repeat(18)), b = vi.fn(async () => 'b'.repeat(18)), c = vi.fn(async () => 'c'.repeat(18));
    await cache('a', a); await cache('b', b); clock = CALENDAR_REFRESH_MS - 1;
    await cache('a', a); expect(a).toHaveBeenCalledOnce();
    await cache('c', c); await cache('a', a); await cache('b', b);
    expect(a).toHaveBeenCalledOnce(); expect(b).toHaveBeenCalledTimes(2);
    clock = CALENDAR_REFRESH_MS; await cache('a', a); expect(a).toHaveBeenCalledTimes(2);
});
it('can retain complete reports above the old size cutoff while enforcing byte limits for Unicode data', async () => {
    const cache = createCalendarCache<string>(CALENDAR_REFRESH_MS, 12, Date.now, { maxEntryBytes: 8_000_000, maxBytes: 24_000_000 });
    const load = vi.fn(async () => 'x'.repeat(2_100_000)); await cache('large', load); await cache('large', load);
    expect(load).toHaveBeenCalledOnce();
    const tiny = createCalendarCache<string>(CALENDAR_REFRESH_MS, 2, Date.now, { maxEntryBytes: 30, maxBytes: 40 });
    const unicode = vi.fn(async () => '界'.repeat(10)); await tiny('unicode', unicode); await tiny('unicode', unicode);
    expect(unicode).toHaveBeenCalledTimes(2);
});
it('does not cache failed or oversized results', async () => {
    const cache = createCalendarCache<string>(30000), load = vi.fn(async () => 'x'.repeat(2_000_001));
    await expect(cache('failed', async () => { throw Error('outage'); })).rejects.toThrow('outage');
    expect(await cache('failed', async () => 'recovered')).toBe('recovered');
    await cache('large', load); await cache('large', load); expect(load).toHaveBeenCalledTimes(2);
});
