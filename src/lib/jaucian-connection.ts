/** Resolve the server-only bridge before leasing work or changing retry dates. */
export function jaucianConnection() {
    const raw = process.env.VEO_JAUCIAN_URL;
    const secret = process.env.VEO_JAUCIAN_SECRET;
    if (!raw || !secret?.trim() || secret !== secret.trim() || /[\r\n]/.test(secret)) return null;
    try {
        const url = new URL(raw);
        if (url.protocol !== 'https:' || url.username || url.password) return null;
        return { target: new URL('/api/veo/handoff', url), secret };
    } catch { return null; }
}

export function postJaucian(connection: NonNullable<ReturnType<typeof jaucianConnection>>, body: unknown, timeoutMs: number) {
    return fetch(connection.target, {
        method: 'POST', redirect: 'error', cache: 'no-store',
        headers: { Authorization: 'Bearer ' + connection.secret, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
    });
}
