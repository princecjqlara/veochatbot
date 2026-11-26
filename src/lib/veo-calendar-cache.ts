/** Small warm-worker cache. Callers recheck live Page and branch scope first. */
export const CALENDAR_REFRESH_MS = 60 * 60 * 1000;
export function createCalendarCache<T>(ttlMs: number, maxEntries = 12, now = Date.now,
    limits = { maxEntryBytes: 2_000_000, maxBytes: 24_000_000 }) {
    const values = new Map<string, { expires: number; value: T; bytes: number }>();
    const pending = new Map<string, Promise<T>>();
    let bytes = 0;
    const remove = (key: string) => { const row = values.get(key); if (row) bytes -= row.bytes; values.delete(key); };
    return async (key: string, load: () => Promise<T>, refresh = false): Promise<T> => {
        const saved = values.get(key);
        if (!refresh && saved && saved.expires > now()) {
            values.delete(key); values.set(key, saved); return saved.value;
        }
        // A repeated Refresh must share the current read rather than start a storm.
        const active = pending.get(key); if (active) return active;
        remove(key);
        const read = load().then(value => {
            const size = new TextEncoder().encode(JSON.stringify(value)).byteLength;
            if (size <= limits.maxEntryBytes && size <= limits.maxBytes) {
                for (const [k, row] of values) if (row.expires <= now()) remove(k);
                while (values.size >= maxEntries || bytes + size > limits.maxBytes) remove(values.keys().next().value!);
                values.set(key, { value, bytes: size, expires: now() + ttlMs }); bytes += size;
            }
            return value;
        }).finally(() => { pending.delete(key); });
        pending.set(key, read); return read;
    };
}
