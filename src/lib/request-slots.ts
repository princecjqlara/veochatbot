/** A brief FIFO wait absorbs read bursts. Mutations never wait in this queue. */
export function createRequestSlots(limit: number, maxQueued = 32, waitMs = 2000) {
    let active = 0;
    const waiting: Array<() => void> = [];
    const grant = () => {
        active++;
        let released = false;
        return () => {
            if (released) return;
            released = true;active--;
            while (active < limit && waiting.length) waiting.shift()!();
        };
    };
    return async (signal: AbortSignal | null | undefined, canWait: boolean): Promise<(() => void) | null> => {
        signal?.throwIfAborted();
        if (active < limit) return grant();
        if (!canWait || waiting.length >= maxQueued) return null;
        return new Promise((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
                clearTimeout(timer);signal?.removeEventListener('abort', abort);
                const at = waiting.indexOf(resume);if (at !== -1) waiting.splice(at, 1);
            };
            const abort = () => {
                if (settled) return;
                settled = true;cleanup();reject(signal?.reason || new DOMException('Request cancelled', 'AbortError'));
            };
            const resume = () => {
                if (settled) return;
                if (signal?.aborted) { abort();return; }
                settled = true;cleanup();resolve(grant());
            };
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;cleanup();resolve(null);
            }, waitMs);
            waiting.push(resume);
            signal?.addEventListener('abort', abort, { once: true });
        });
    };
}
