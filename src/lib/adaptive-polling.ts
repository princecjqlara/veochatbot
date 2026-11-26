/** Poll only while visible, wait for each request, and back off after failures. */
export function startAdaptivePolling(task: (signal: AbortSignal) => Promise<unknown>, options: {
    intervalMs: number; immediate?: boolean; maxDelayMs?: number;
    visibility?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;
}) {
    const visibility = options.visibility ?? (typeof document === 'undefined' ? undefined : document);
    let stopped = false, running = false, failures = 0, retryAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined, controller: AbortController | undefined;
    const schedule = () => {
        if (stopped || visibility?.hidden) return;
        // A backoff cap must never shorten the caller's normal interval.
        const cap = Math.max(options.intervalMs, options.maxDelayMs ?? 120_000);
        const delay = Math.min(cap, options.intervalMs * 2 ** failures);
        timer = setTimeout(() => void run(), Math.max(delay, retryAt - Date.now()));
    };
    const run = async () => {
        if (stopped || running || visibility?.hidden) return;
        running = true; controller = new AbortController();
        try { await task(controller.signal); failures = 0; retryAt = 0; }
        catch (error) {
            failures = Math.min(5, failures + 1);
            const cooldown = (error as { retryAfterMs?: number } | null)?.retryAfterMs;
            retryAt = Date.now() + (typeof cooldown === 'number' && Number.isFinite(cooldown) ? Math.max(0, Math.min(86_400_000, cooldown)) : 0);
        }
        finally { running = false; schedule(); }
    };
    const onVisibility = () => {
        if (timer) clearTimeout(timer);
        if (!visibility?.hidden && !running) {
            if (failures > 0) schedule();
            else void run();
        }
    };
    visibility?.addEventListener('visibilitychange', onVisibility);
    if (options.immediate) void run(); else schedule();
    return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        controller?.abort();
        visibility?.removeEventListener('visibilitychange', onVisibility);
    };
}
