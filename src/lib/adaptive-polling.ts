export type AdaptivePollingOptions = {
    intervalMs: number; immediate?: boolean; maxDelayMs?: number;
    visibility?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;
    connectivity?: { readonly online: boolean; addEventListener: Window['addEventListener']; removeEventListener: Window['removeEventListener'] };
};

/** Poll only while visible and online, without overlapping or focus bursts. */
export function createAdaptivePoller(task: (signal: AbortSignal) => Promise<unknown>, options: AdaptivePollingOptions) {
    const visibility = options.visibility ?? (typeof document === 'undefined' ? undefined : document);
    const connectivity = options.connectivity ?? (typeof window === 'undefined' || !window.addEventListener ? undefined : {
        get online() { return typeof navigator === 'undefined' || navigator.onLine !== false; },
        addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
    });
    let stopped = false, running = false, failures = 0, retryAt = 0, refreshPending = false;
    let nextRunAt = Date.now() + (options.immediate ? 0 : options.intervalMs);
    let timer: ReturnType<typeof setTimeout> | undefined, controller: AbortController | undefined;
    const paused = () => visibility?.hidden || connectivity?.online === false;
    const schedule = () => {
        if (timer) clearTimeout(timer);
        if (stopped || paused() || running) return;
        timer = setTimeout(() => void run(), Math.max(0, nextRunAt - Date.now(), retryAt - Date.now()));
    };
    const run = async () => {
        if (stopped || running || paused()) return;
        if (Date.now() < retryAt) { schedule(); return; }
        running = true; controller = new AbortController();
        try { await task(controller.signal); failures = 0; retryAt = 0; }
        catch (error) {
            failures = Math.min(5, failures + 1);
            const cooldown = (error as { retryAfterMs?: number } | null)?.retryAfterMs;
            retryAt = Date.now() + (typeof cooldown === 'number' && Number.isFinite(cooldown) ? Math.max(0, Math.min(86_400_000, cooldown)) : 0);
        }
        finally {
            running = false;
            // A backoff cap must never shorten the caller's normal interval.
            const cap = Math.max(options.intervalMs, options.maxDelayMs ?? 120_000);
            nextRunAt = Date.now() + Math.min(cap, options.intervalMs * 2 ** failures);
            if (failures > 0) retryAt = Math.max(retryAt, nextRunAt);
            if (refreshPending && failures === 0) nextRunAt = Date.now();
            refreshPending = false;
            schedule();
        }
    };
    const onVisibility = () => {
        if (timer) clearTimeout(timer);
        if (!stopped && !paused() && !running) {
            if (Date.now() >= Math.max(nextRunAt, retryAt)) void run();
            else schedule();
        }
    };
    visibility?.addEventListener('visibilitychange', onVisibility);
    connectivity?.addEventListener('online', onVisibility);
    connectivity?.addEventListener('offline', onVisibility);
    if (options.immediate) void run(); else schedule();
    const stop = () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        controller?.abort();
        visibility?.removeEventListener('visibilitychange', onVisibility);
        connectivity?.removeEventListener('online', onVisibility);
        connectivity?.removeEventListener('offline', onVisibility);
    };
    return { stop, refresh: (afterCurrent = false) => {
        if (stopped) return;
        if (running) { refreshPending ||= afterCurrent; return; }
        nextRunAt = Date.now();
        if (timer) clearTimeout(timer);
        void run();
    } };
}

export function startAdaptivePolling(task: (signal: AbortSignal) => Promise<unknown>, options: AdaptivePollingOptions) {
    return createAdaptivePoller(task, options).stop;
}
