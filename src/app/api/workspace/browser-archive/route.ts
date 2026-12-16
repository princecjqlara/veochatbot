import { browserArchiveEnabled } from '@/lib/browser-archive-policy';
import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { uuid, workspaceEnabled, workspaceScope } from '@/lib/veo-workspace';
import { getSupabaseAdmin } from '@/lib/supabase';
import { readStorageMetrics } from '@/lib/veo-storage-health';
import { runEventArchive } from '@/lib/veo-event-archive-worker.mjs';
import { restoreBrowserCopy, sealArchive } from '@/lib/browser-archive-encryption';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;
const headers = { 'Cache-Control': 'private, no-store' };
const json = (data: object, status = 200) => NextResponse.json(data, { status, headers });
const maxPacket = 262144 + 28;

export async function POST(request: NextRequest) {
    if (request.headers.get('origin') !== request.nextUrl.origin || request.headers.get('x-veo-archive') !== '1') return json({error:'Invalid archive request'}, 403);
    if (process.env.VEO_HISTORY_TRANSFERS_ENABLED !== 'true' || !browserArchiveEnabled(false)) return json({ skipped: 'disabled' });
    try {
        const session = await getSessionFromRequest(request);
        if (!session?.user?.id) return json({ error: 'Sign in required' }, 401);
        const actor = session.user.id, scope = await workspaceScope(actor, request);
        if (!workspaceEnabled() || scope?.role !== 'owner') return json({ error: 'Head access required' }, 403);
        const id = request.headers.get('x-archive-id');
        let packet: Buffer | undefined;
        if (id !== null && (!uuid(id) || !request.body)) return json({error:'Invalid archive receipt'}, 400);
        if (request.body) {
            const chunks: Uint8Array[] = [];
            const reader = request.body.getReader();
            let length = 0;
            for (;;) {
                const {value, done} = await reader.read();
                if (done) break;
                if (!id && value.length) { await reader.cancel(); return json({error:'Invalid archive receipt'}, 400); }
                length += value.length;
                if (length > maxPacket) { await reader.cancel(); return json({error:'Oversized receipt'}, 413); }
                chunks.push(value);
            }
            if (id && !length) return json({error:'Invalid archive receipt'}, 400);
            if (id) packet = Buffer.concat(chunks);
        }
        const db = getSupabaseAdmin(request.signal);
        // The Head can resume archiving even when the laptop scheduler is offline.
        const health = await db.rpc('veo_storage_status');
        if (health.error) throw Error('Storage health unavailable');
        if (!health.data?.metrics_fresh || !health.data?.resource_metrics_fresh) {
            const metrics = await readStorageMetrics();
            const checkpoint = await db.rpc('veo_record_storage_metrics', { p_metrics: metrics });
            if (checkpoint.error) throw Error('Storage measurement unavailable');
        }
        let offer: Response | undefined;
        let queueEmpty = false;
        const result = await runEventArchive(db, {
            enabled: true, manual: true, tenantId: scope.tenant_id, maxBatches: 1, maxMs: 20000,
            onIdle: () => { queueEmpty = true; },
            beforeCommit: async (m: {id:string;tenant_id:string;page_id:string}, bytes: Buffer) => {
                const access = await db.rpc('veo_can_page', { p_actor: actor, p_page: m.page_id });
                if (m.tenant_id !== scope.tenant_id || access.error || access.data !== true) throw Error('Archive Page unavailable');
                if (packet && id === m.id) {
                    try {
                        if (restoreBrowserCopy(packet, actor, scope.tenant_id, id).equals(bytes)) return true;
                    } catch { /* Replace an unreadable device copy before retiring any rows. */ }
                }
                const sealed = sealArchive(bytes, actor, scope.tenant_id, m.id);
                offer = new Response(new Uint8Array(sealed), {headers:{...headers,'Content-Type':'application/octet-stream','X-Archive-Id':m.id}});
                return false;
            }
        });
        return offer || json({ archived_rows: result.archived_rows, deferred: result.deferred, queue_empty: queueEmpty, scans: result.scans || 0 });
    } catch {
        return json({ error: 'Archive paused. Existing copies are retained.' }, 503);
    }
}
