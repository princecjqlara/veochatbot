import { isSupabaseTimeoutOrOverload, isSupabaseUnavailable } from './supabase-errors';
import { retryAfterMilliseconds } from './retry-after';
import { createRequestSlots } from './request-slots';

/** SQL admission contention is a completed database response. Preserve the
 * error for its caller, but let that worker checkpoint and release its lease.
 * Real connection, statement-timeout and gateway failures still open the gate. */
async function isBackgroundDeferral(response: Response) {
    if (![500, 503].includes(response.status) || !response.headers.get('content-type')?.includes('application/json')) return false;
    try { return (await response.clone().json())?.code === '55P03'; }
    catch { return false; }
}

/** Protect each warm server worker; persisted queue leases still coordinate
 * separate workers. Successful recovery probes restore normal throughput. */
export function createSupabaseAvailabilityGate(fetcher: typeof fetch, maxConcurrent = 4, readRpcs: readonly string[] = []): typeof fetch {
    let failures = 0, reopenAt = 0, probing = false, generation = 0;
    const acquire = createRequestSlots(maxConcurrent);
    const recovering = () => new Response(JSON.stringify({
        code: 'SUPABASE_CIRCUIT_OPEN', message: 'The database is recovering. Please retry shortly.'
    }), { status: 503, headers: { 'Content-Type': 'application/json',
        'Retry-After': String(Math.max(1, Math.ceil((reopenAt - Date.now()) / 1000))) } });
    const failed = (startedGeneration: number, retryAfter: string | null = null) => {
        // Requests from a failed batch may finish after a successful recovery
        // probe. Their old errors must not restart or extend the cooldown.
        if (startedGeneration !== generation) return;
        failures = Math.min(5, failures + 1);
        reopenAt = Date.now() + Math.max(retryAfterMilliseconds(retryAfter), Math.min(30_000, 2_000 * 2 ** (failures - 1)));
        generation++;
    };
    return async (input, init) => {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        signal?.throwIfAborted();
        if (probing || Date.now() < reopenAt) return recovering();
        const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        const url = new URL(input instanceof Request ? input.url : String(input));
        const rpc = /^\/rest\/v1\/rpc\/([^/]+)$/.exec(url.pathname)?.[1];
        const canWait = method === 'GET' || method === 'HEAD' || method === 'POST' && !!rpc && readRpcs.includes(rpc);
        const release = await acquire(signal, canWait);
        if (!release) return Response.json({
            code: 'SUPABASE_CAPACITY_BUSY', message: 'Database capacity is busy. Retry shortly.'
        }, { status: 503, headers: { 'Retry-After': '2' } });
        let probe = false, startedGeneration = generation, attempted = false;
        let bodyOwnsProbe = false, bodyOwnsSlot = false;
        try {
            signal?.throwIfAborted();
            // A request waiting for a slot must respect a newer provider
            // cooldown instead of starting a second wave after a failure.
            if (probing || Date.now() < reopenAt) return recovering();
            probe = reopenAt > 0;startedGeneration = generation;
            if (probe) probing = true;
            const healthy = () => {
                if (generation !== startedGeneration) return;
                failures = 0;reopenAt = 0;
                if (probe) generation++;
            };
            attempted = true;
            const response = await fetcher(input, init);
            const unavailable = response.status === 429 || response.status >= 500 && !(await isBackgroundDeferral(response));
            if (unavailable) failed(startedGeneration, response.headers.get('retry-after'));
            else if (!probe || !response.body) healthy();
            // Headers can arrive before a stalled response body. Observe body
            // failures too, while preserving cancellation and generation fences.
            if (unavailable || !response.body) return response;
            const reader = response.body.getReader();
            bodyOwnsProbe = probe;
            bodyOwnsSlot = true;
            let settled = false;
            const finish = (complete: boolean) => {
                if (settled) return;
                settled = true;
                release();
                if (probe) { if (complete) healthy();probing = false; }
            };
            const body = new ReadableStream<Uint8Array>({
                async pull(controller) {
                    try { const part = await reader.read();if (part.done) { finish(true);controller.close(); } else controller.enqueue(part.value); }
                    catch (error) {
                        if (isSupabaseUnavailable(error) && (!signal?.aborted || isSupabaseTimeoutOrOverload(signal.reason))) failed(startedGeneration);
                        finish(false);
                        controller.error(error);
                    }
                },
                cancel(reason) { finish(false);return reader.cancel(reason); }
            });
            return new Response(body, {status: response.status, statusText: response.statusText, headers: response.headers});
        } catch (error) {
            if (attempted && isSupabaseUnavailable(error) && (!signal?.aborted || isSupabaseTimeoutOrOverload(signal.reason))) failed(startedGeneration);
            throw error;
        } finally { if (!bodyOwnsSlot) release(); if (probe && !bodyOwnsProbe) probing = false; }
    };
}
