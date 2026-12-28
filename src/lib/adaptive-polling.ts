export type AdaptivePollingOptions = {
    intervalMs: number; immediate?: boolean; maxDelayMs?: number;
    /** For passive dashboards only. After two minutes of inactivity, slow the timer until interaction. */
    idleIntervalMs?: number;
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
    let lastInteraction = Date.now(), activeDeadline = nextRunAt;
    const activityEvents = options.idleIntervalMs && options.idleIntervalMs > options.intervalMs
        ? ['pointerdown', 'keydown', 'wheel', 'touchstart'] : [];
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
            activeDeadline = nextRunAt;
            if (!refreshPending && !failures && visibility && activityEvents.length && Date.now() - lastInteraction >= 120000) {
                nextRunAt = Date.now() + options.idleIntervalMs!;
            }
            refreshPending = false;
            schedule();
        }
    };
    const onActivity = () => {
        lastInteraction = Date.now();
        if (stopped || running || paused() || activeDeadline >= nextRunAt) return;
        nextRunAt = activeDeadline;
        schedule();
    };
    const onVisibility = () => {
        if (timer) clearTimeout(timer);
        if (!stopped && !paused() && !running) {
            lastInteraction = Date.now();
            nextRunAt = Math.min(nextRunAt, activeDeadline);
            if (Date.now() >= Math.max(nextRunAt, retryAt)) void run();
            else schedule();
        }
    };
    visibility?.addEventListener('visibilitychange', onVisibility);
    for (const event of activityEvents) visibility?.addEventListener(event, onActivity, { passive: true });
    connectivity?.addEventListener('online', onVisibility);
    connectivity?.addEventListener('offline', onVisibility);
    if (options.immediate) void run(); else schedule();
    const stop = () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        controller?.abort();
        visibility?.removeEventListener('visibilitychange', onVisibility);
        for (const event of activityEvents) visibility?.removeEventListener(event, onActivity);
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
