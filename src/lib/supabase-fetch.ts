import { supabaseReadBudget } from './supabase-read-budget';

const retryableStatuses = new Set([502, 503, 504, 520, 521, 522, 523, 524]);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const SUPABASE_REQUEST_TIMEOUT_MS = 10_000;

function requestSignal(input: RequestInfo | URL, init?: RequestInit) {
    return init?.signal ?? (input instanceof Request ? input.signal : undefined);
}

async function fetchSupabaseOnce(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const parentSignal = requestSignal(input, init);
    const abortFromParent = () => controller.abort(parentSignal?.reason);
    parentSignal?.throwIfAborted();
    parentSignal?.addEventListener('abort', abortFromParent, { once: true });
    const timeout = setTimeout(() => controller.abort(Object.assign(new Error('Supabase request timed out'), {
        code: 'SUPABASE_REQUEST_TIMEOUT'
    })), supabaseReadBudget(parentSignal) ?? SUPABASE_REQUEST_TIMEOUT_MS);
    const cleanup = () => {
        clearTimeout(timeout);
        parentSignal?.removeEventListener('abort', abortFromParent);
    };
    try {
        const response = await globalThis.fetch(input, { ...init, signal: controller.signal });
        controller.signal.throwIfAborted();
        if (!response.body) { cleanup(); return response; }
        const reader = response.body.getReader();
        let settled = false;
        // fetch resolves at the headers. Keep the deadline alive until the SDK
        // consumes the body, including a stalled JSON response after HTTP 200.
        let abortBody: () => void;
        const finish = () => {
            settled = true;
            cleanup();
            controller.signal.removeEventListener('abort', abortBody);
        };
        const body = new ReadableStream<Uint8Array>({
            start(stream) {
                abortBody = () => {
                    if (settled) return;
                    finish();
                    stream.error(controller.signal.reason);
                    void reader.cancel(controller.signal.reason).catch(() => {});
                };
                controller.signal.addEventListener('abort', abortBody, { once: true });
                if (controller.signal.aborted) abortBody();
            },
            async pull(stream) {
                try {
                    const { done, value } = await reader.read();
                    if (settled) return;
                    if (done) { finish(); stream.close(); }
                    else stream.enqueue(value);
                } catch (error) {
                    if (settled) return;
                    finish();
                    stream.error(error);
                }
            },
            cancel(reason) { finish(); return reader.cancel(reason); }
        });
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
        cleanup();
        if (controller.signal.aborted) throw controller.signal.reason;
        throw error;
    }
}

/** Retry only idempotent reads. A timed-out write may already have reached Postgres. */
export async function supabaseFetch(input: RequestInfo | URL, init?: RequestInit, readAttempts = 1): Promise<Response> {
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const canRetry = method === 'GET' || method === 'HEAD';
    const parentSignal = requestSignal(input, init);
    let response: Response | undefined;
    const attempts = canRetry ? Math.max(1, Math.min(3, readAttempts)) : 1;

    for (let attempt = 0; attempt < attempts; attempt++) {
        parentSignal?.throwIfAborted();
        if (attempt) await sleep(attempt * 250);
        parentSignal?.throwIfAborted();
        try {
            response = await fetchSupabaseOnce(input, init);
            // Provider cooldowns belong to the availability gate and caller.
            // A transport retry must never run ahead of a Retry-After header.
            if (response.headers.has('retry-after') || !retryableStatuses.has(response.status) || attempt === attempts - 1) break;
            await response.body?.cancel();
        } catch (error) {
            response = undefined;
            if (parentSignal?.aborted || attempt === attempts - 1) throw error;
        }
    }

    if (!response) throw new Error('Supabase response unavailable');
    if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        await response.body?.cancel();
        return Response.json({ code: 'SUPABASE_RATE_LIMITED', message: 'The database is rate limited. Please retry after the server cooldown.' }, {
            status: 429, headers: retryAfter ? { 'Retry-After': retryAfter } : undefined
        });
    }
    const isCloudflareTimeout = response.status >= 520 && response.status <= 524;
    const isHtmlServerError = response.status >= 500 && response.headers.get('content-type')?.includes('text/html');
    if (!isCloudflareTimeout && !isHtmlServerError) return response;

    await response.body?.cancel();
    const ray = response.headers.get('cf-ray');
    return new Response(JSON.stringify({
        message: `Supabase API temporarily unavailable (HTTP ${response.status})`,
        code: `SUPABASE_UPSTREAM_${response.status}`
    }), {
        status: response.status,
        headers: {
            'content-type': 'application/json',
            ...(ray ? { 'x-supabase-upstream-ray': ray } : {})
        }
    });
}
