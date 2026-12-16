import { browserArchiveEnabled } from '@/lib/browser-archive-policy';
import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { getSupabaseAdmin } from '@/lib/supabase';
import { uuid, workspaceEnabled, workspaceScope } from '@/lib/veo-workspace';
import { restoreBrowserCopy, sealArchive } from '@/lib/browser-archive-encryption';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const json = (body: object, status = 200) => NextResponse.json(body, {status, headers});
const limit = 262144;

export async function POST(req: NextRequest) {
    if (!workspaceEnabled() || req.headers.get('origin') !== req.nextUrl.origin || req.headers.get('x-veo-archive') !== '1') return json({},403);
    const download = req.nextUrl.searchParams.get('download') === '1';
    const id = req.headers.get('x-archive-id');
    if (download && !id) return json({},400);
    if (!download && (process.env.VEO_HISTORY_TRANSFERS_ENABLED !== 'true' || !browserArchiveEnabled(true))) return json({ skipped: 'disabled' });
    try {
        const actor = (await getSessionFromRequest(req))?.user?.id;
        if (!actor) return json({},401);
        const scope = await workspaceScope(actor,req);
        if (scope?.role !== 'owner' || !scope.page_ids.length) return json({},403);

        if (id) {
            if (!uuid(id) || !req.body) return json({},400);
            const reader = req.body.getReader(), chunks: Uint8Array[] = [];
            let size = 0;
            for (;;) {
                const {value,done} = await reader.read();
                if (done) break;
                size += value.length;
                if (size > limit) { await reader.cancel(); return json({},413); }
                chunks.push(value);
            }
            const bytes = Buffer.concat(chunks);
            const packet = JSON.parse(restoreBrowserCopy(bytes,actor,scope.tenant_id,id).toString('utf8'));
            if (packet.category !== 'calendar' || !scope.page_ids.includes(packet.page)) return json({},403);
            if (download) {
                return json({page:packet.page,rows:packet.rows});
            }
            // Preserve an immutable recovery copy before atomically retiring identical rows.
            const db = getSupabaseAdmin(req.signal);
            const store = db.storage.from('veo-head-calendar-backups');
            const path = scope.tenant_id+'/calendar/'+actor+'/'+id+'.bin';
            const upload = await store.upload(path,bytes,{upsert:false,contentType:'application/octet-stream'});
            if (upload.error && !/already exists|duplicate/i.test(upload.error.message)) throw upload.error;
            const read = await store.download(path);
            if (read.error || !Buffer.from(await read.data.arrayBuffer()).equals(bytes)) throw Error('Calendar backup verification failed');
            const result = await db.rpc('veo_head_calendar_batch',{p_actor:actor,p_page:packet.page,p_archive:id,p_rows:packet.rows});
            if (result.error?.code === 'PVA01') return json({queue_empty:true});
            if (result.error) throw result.error;
            return json({archived_rows:result.data,queue_empty:true});
        }
        const index = Number(req.nextUrl.searchParams.get('page') || 0);
        if (!Number.isSafeInteger(index) || index < 0) return json({},400);
        const page = scope.page_ids[index % scope.page_ids.length];
        const result = await getSupabaseAdmin(req.signal).rpc('veo_head_calendar_batch',{p_actor:actor,p_page:page});
        if (result.error) throw result.error;
        if (!result.data?.length) return json({queue_empty:true,page_count:scope.page_ids.length});
        const rows = result.data.slice();
        let raw = Buffer.from(JSON.stringify({category:'calendar',page,rows}));
        while (raw.length + 28 > limit && rows.length > 1) {
            rows.splice(Math.ceil(rows.length/2));
            raw = Buffer.from(JSON.stringify({category:'calendar',page,rows}));
        }
        if (raw.length + 28 > limit) throw Error('Calendar record exceeds device packet limit');
        const key = randomUUID();
        return new Response(new Uint8Array(sealArchive(raw,actor,scope.tenant_id,key)),{headers:{...headers,'Content-Type':'application/octet-stream','X-Archive-Id':key}});
    } catch { return json({deferred:true},503); }
}
