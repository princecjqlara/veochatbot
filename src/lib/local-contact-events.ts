/** Same-origin HttpOnly session authentication. Payloads contain invalidations only. */
export function subscribeLocalContactUpdates(pageId: string, refresh: () => void) {
    let stopped = false, stream: EventSource | null = null, retry = 0;
    let reconnect: ReturnType<typeof setTimeout> | undefined, coalesce: ReturnType<typeof setTimeout> | undefined;
    const update = () => { if (!coalesce) coalesce = setTimeout(() => { coalesce = undefined;if (!stopped) refresh(); }, 250); };
    const open = () => {
        if (stopped) return;
        const prefix = process.env.NEXT_PUBLIC_VEO_LOCAL_BACKEND === 'true' ? '/api/local-backend' : '/api/local-test';
        stream = new EventSource(prefix + '/events?page_id=' + encodeURIComponent(pageId));
        stream.addEventListener('refresh', update);
        stream.onopen = () => { retry = 0;update(); };
        stream.onerror = () => {
            stream?.close();stream = null;update();
            reconnect = setTimeout(open, Math.min(30000, 1000 * 2 ** Math.min(retry++,5)) + Math.random()*500);
        };
    };
    // Refresh even after missed NOTIFY messages or a sleeping/background browser.
    const fallback = setInterval(() => { if (!document.hidden && (typeof navigator === 'undefined' || navigator.onLine !== false)) update(); }, 300000);
    const visible = () => { if (!document.hidden) update(); };
    document.addEventListener('visibilitychange', visible);open();
    return () => { stopped = true;stream?.close();clearTimeout(reconnect);clearTimeout(coalesce);clearInterval(fallback);document.removeEventListener('visibilitychange',visible); };
}
