import { createAdaptivePoller, type AdaptivePollingOptions } from './adaptive-polling';

export type SharedPollingSubscription = { stop: () => void; refresh: () => void; invalidate: () => void };
type Listener<T> = {
    load: (signal: AbortSignal) => Promise<T>;
    onData: (data: T) => void;
    onError: (error: unknown) => void;
    onPending?: () => void;
};
type Entry<T> = {
    listeners: Set<Listener<T>>;
    poller?: ReturnType<typeof createAdaptivePoller>;
    snapshot?: { value: T; at: number };
    generation: number;
};

/** One read/timer per matching scope, resource and cadence in this document.
 * Scope must identify the signed-in user and relevant permission context;
 * resource must include all filters. JSON snapshots live only while subscribed.
 * Mutations and authentication decisions must always go through the server.
 */
export function createSharedJsonPolling() {
    const entries = new Map<string, Entry<unknown>>();
    const environments = new WeakMap<object, number>();
    let sequence = 0;
    const environmentId = (value: object | undefined) => {
        if (!value) return 0;
        if (!environments.has(value)) environments.set(value, ++sequence);
        return environments.get(value);
    };
    return function subscribe<T>(scope: string, resource: string, listener: Listener<T>, options: AdaptivePollingOptions): SharedPollingSubscription {
        if (!scope.trim() || !resource.trim() || !Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
            throw Error('Shared polling requires an explicit scope, resource and positive interval');
        }
        const key = JSON.stringify([scope, resource, options.intervalMs, options.maxDelayMs ?? 120_000, options.idleIntervalMs,
            environmentId(options.visibility ?? (typeof document === 'undefined' ? undefined : document)),
            environmentId(options.connectivity ?? (typeof window === 'undefined' ? undefined : window))]);
        let entry = entries.get(key) as Entry<T> | undefined;
        const existing = Boolean(entry);
        if (!entry) {
            entry = { listeners: new Set(), generation: 0 };
            entries.set(key, entry as Entry<unknown>);
        }
        const current = entry;
        current.listeners.add(listener);
        let stopped = false;
        // Each consumer gets its own JSON value, so local edits cannot mutate a
        // sibling view or the shared snapshot. No response is stored on disk.
        const deliver = (target: Listener<T>, value: T) => {
            if (!current.listeners.has(target)) return;
            try { target.onData(structuredClone(value)); }
            catch (error) { try { target.onError(error); } catch { /* Isolate consumer failures. */ } }
        };
        if (!existing) {
            current.poller = createAdaptivePoller(async signal => {
                for (const target of [...current.listeners]) {
                    try { target.onPending?.(); } catch { /* One view cannot stop the shared read. */ }
                }
                const owner = current.listeners.values().next().value;
                if (!owner) return;
                const generation = current.generation;
                try {
                    const value = await owner.load(signal);
                    if (signal.aborted || !current.listeners.size || generation !== current.generation) return;
                    current.snapshot = { value: structuredClone(value), at: Date.now() };
                    for (const target of [...current.listeners]) deliver(target, value);
                } catch (error) {
                    current.snapshot = undefined;
                    if (!signal.aborted) for (const target of [...current.listeners]) {
                        if (current.listeners.has(target)) try { target.onError(error); } catch { /* Isolate consumer failures. */ }
                    }
                    throw error; // Keep the shared backoff and Retry-After deadline.
                }
            }, options);
        } else if (current.snapshot && Date.now() - current.snapshot.at < options.intervalMs) {
            deliver(listener, current.snapshot.value);
        } else if (options.immediate) {
            // refresh coalesces an active request and honors its cooldown.
            current.poller?.refresh();
        }
        return {
            refresh: () => { if (!stopped) current.poller?.refresh(); },
            invalidate: () => {
                if (stopped) return;
                current.generation++;
                current.snapshot = undefined;
                current.poller?.refresh(true);
            },
            stop: () => {
                if (stopped) return;
                stopped = true;
                current.listeners.delete(listener);
                if (!current.listeners.size) {
                    current.poller?.stop();
                    current.snapshot = undefined;
                    if (entries.get(key) === current) entries.delete(key);
                }
            }
        };
    };
}

export const subscribeSharedJsonPolling = createSharedJsonPolling();
