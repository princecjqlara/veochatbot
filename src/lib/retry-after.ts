/** Accept both HTTP Retry-After formats; discard invalid and past values. */
export function retryAfterMilliseconds(value: string | null, now = Date.now()): number {
    if (!value?.trim()) return 0;
    const text = value.trim();
    const delay = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
    return Number.isFinite(delay) && delay > 0 ? Math.min(86_400_000, Math.ceil(delay)) : 0;
}

export function responseError(response: Response, message: string) {
    return Object.assign(new Error(message), {
        status: response.status,
        retryAfterMs: retryAfterMilliseconds(response.headers.get('retry-after'))
    });
}
