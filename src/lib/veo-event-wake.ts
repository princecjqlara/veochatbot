import { waitUntil } from '@vercel/functions';
import type { NextRequest } from 'next/server';
import { processWorkspaceEvents } from './veo-events';

let active: Promise<void> | null = null;
let requested = false;

/** Wake only after durable ingestion. Bursts share one bounded local task;
 * the existing database lease coordinates separate serverless instances.
 * The scheduled recovery worker retains responsibility for expired leases,
 * retries, restarts and work left over at the execution budget.
 */
export function wakeWorkspaceEvents(handler: (request: NextRequest) => Promise<Response>, origin: string) {
    if (process.env.VEO_WORKSPACE_ENABLED !== 'true' || process.env.VEO_WEBHOOK_WAKE_ENABLED === 'false') return;
    requested = true;
    if (!active) {
        const deadline = Date.now() + 20000;
        active = Promise.resolve().then(async () => {
            do {
                requested = false;
                await processWorkspaceEvents(handler, origin, Math.max(0, deadline - Date.now()), { maxEvents: 200 });
            } while (requested && Date.now() < deadline - 1000);
        }).catch(() => {
            console.warn('[WEBHOOK_WAKE] Saved events remain queued for recovery');
        }).finally(() => { active = null;requested = false; });
    }
    // A plain unawaited promise can be frozen after Vercel sends the ACK.
    // Local servers can continue it normally; the runtime helper retains it
    // for the request lifetime on Vercel.
    waitUntil(active);
}
