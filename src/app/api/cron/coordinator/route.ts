import { NextRequest, NextResponse } from 'next/server';
import { GET as photos } from '../receipt-photos/route';
import { GET as dispatch } from '../editor-dispatch/route';
import { GET as inquiries } from '../inquiry-history/route';
import { GET as quotas } from '../quotas/route';
import { GET as incentives } from '../incentives/route';
import { GET as health } from '../database-health/route';
import { GET as archives } from '../event-archives/route';
import { GET as archiveCleanup } from '../event-archive-cleanup/route';
import { GET as exportQueue } from '../exports/route';
import { GET as ads } from '../meta-ads-sync/route';
import { GET as workspace } from '../workspace/route';
import { GET as events } from '../workspace-events/route';
import { GET as identities } from '../contact-identities/route';
import { GET as profiles } from '../contact-profiles/route';
import { GET as tags } from '../messaging-auto-tag/route';
import { GET as chatbot } from '../chatbot/route';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;
const protocol = 'veo-cron-batch-v1';
const handlers: Record<string, (r: NextRequest) => Promise<Response>> = {
    'receipt-photos': photos, 'editor-dispatch': dispatch, 'inquiry-history': inquiries,
    quotas, incentives, 'database-health': health, 'event-archives': archives,
    'event-archive-cleanup': archiveCleanup, exports: exportQueue,
    'meta-ads-sync': ads, workspace, 'workspace-events': events,
    'contact-identities': identities, 'contact-profiles': profiles, 'messaging-auto-tag': tags, chatbot
};
function authorized(r: NextRequest) { return !!process.env.CRON_SECRET && r.headers.get('authorization') === `Bearer ${process.env.CRON_SECRET}`; }
export async function GET(request: NextRequest) {
    if (!authorized(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (process.env.VEO_CRON_COORDINATOR_ENABLED === 'false') return NextResponse.json({ error: 'Unavailable' }, { status: 404 });
    return NextResponse.json({ protocol, maxBatch: 2 }, { headers: { 'Cache-Control': 'no-store' } });
}
export async function POST(request: NextRequest) {
    if (!authorized(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (process.env.VEO_CRON_COORDINATOR_ENABLED === 'false') return NextResponse.json({ error: 'Unavailable' }, { status: 404 });
    let jobs: Array<{ path: string; runId: string }>;
    try {
        const raw = await request.text();if (raw.length > 4096) throw Error();
        const input = JSON.parse(raw);jobs = input.jobs;
        if (input.protocol !== protocol || !Array.isArray(jobs) || !jobs.length || jobs.length > 2 || new Set(jobs.map(j => j?.path)).size !== jobs.length || new Set(jobs.map(j => j?.runId)).size !== jobs.length) throw Error();
        for (const job of jobs) if (!job || typeof job.path !== 'string' || !/^\/api\/cron\/[a-z0-9-]+$/.test(job.path) ||
            !Object.hasOwn(handlers, job.path.slice('/api/cron/'.length)) || !/^[a-f0-9-]{36}$/.test(job.runId)) throw Error();
    } catch { return NextResponse.json({ error: 'Invalid bounded job batch' }, { status: 400 }); }
    const encoder = new TextEncoder();
    // Direct calls stay in this invocation. No HTTP fan-out and no extra
    // execution slots; existing item and background leases stay authoritative.
    const stream = new ReadableStream<Uint8Array>({ async start(controller) {
        let disconnected = false;
        const emit = (value: unknown) => { if (!disconnected) try { controller.enqueue(encoder.encode(JSON.stringify(value) + '\n')); } catch { disconnected = true; } };
        await Promise.all(jobs.map(async job => {
            try {
                if (process.env.VEO_DATABASE_RECOVERY_MODE === 'true') {
                    emit({ protocol, ...job, status: 200, retryAfter: '60', payload: { success: true, skipped: true, reason: 'database_recovery' } });return;
                }
                const resume = Date.parse(process.env.VEO_BACKGROUND_PAUSED_UNTIL || '');
                if (job.path !== '/api/cron/receipt-photos' && Number.isFinite(resume) && resume > Date.now()) {
                    emit({ protocol, ...job, status: 503, retryAfter: String(Math.min(60, Math.max(1, Math.ceil((resume - Date.now()) / 1000)))),
                        payload: { ok: false, skipped: true, reason: 'temporary_background_pause' } });return;
                }
                const response = await handlers[job.path.slice('/api/cron/'.length)](new NextRequest(new URL(job.path, request.url), {
                    headers: { authorization: request.headers.get('authorization')! }, signal: request.signal
                }));
                const body = await response.text();if (body.length > 1024 ** 2) throw Error();
                emit({ protocol, ...job, status: response.status, retryAfter: response.headers.get('retry-after'), payload: JSON.parse(body) });
            } catch { emit({ protocol, ...job, status: 503, retryAfter: '60', payload: { ok: false, error: 'Job needs independent recovery' } }); }
        }));
        if (!disconnected) try { controller.close(); } catch { /* Client already left; item leases retain recovery. */ }
    }});
    return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
