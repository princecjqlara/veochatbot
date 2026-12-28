import { NextRequest, NextResponse } from 'next/server';
import { createHash, timingSafeEqual } from 'node:crypto';
import { getSupabaseAdmin } from '@/lib/supabase';
import { uuid } from '@/lib/veo-workspace';
import { connectedVeoTenant, veoDirectory } from '@/lib/veo-jaucian';
import {productionPages,videoStage} from '@/lib/video-project';
import { requestDeadline } from '@/lib/request-deadline';
import { isSupabaseUnavailable } from '@/lib/supabase-errors';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;
type HandoffDb = ReturnType<typeof getSupabaseAdmin>;
// Jaucian's shortest caller timeout is 15s. Cancel every database request on
// this path before that timeout, including directory pagination and storage.
const HANDOFF_TIMEOUT_MS = 12_000;
function authenticated(request: NextRequest) {
    const expected = Buffer.from(`Bearer ${process.env.VEO_JAUCIAN_SECRET || ''}`), supplied = Buffer.from(request.headers.get('authorization') || '');
    return !!process.env.VEO_JAUCIAN_SECRET && expected.length === supplied.length && timingSafeEqual(expected, supplied);
}
async function handleRequest(request: NextRequest, operation: (db: HandoffDb, signal: AbortSignal) => Promise<NextResponse>) {
    if (!authenticated(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    try {
        return await requestDeadline(signal => operation(getSupabaseAdmin(signal), signal), HANDOFF_TIMEOUT_MS, request.signal);
    } catch (error: any) {
        const status = error instanceof SyntaxError ? 400 : isSupabaseUnavailable(error) ? 503 : error.status || 503;
        if (status === 503) console.warn('[JAUCIAN_HANDOFF] unavailable', {
            code: String(error.code || error.cause?.code || 'UNKNOWN').replace(/[^A-Z0-9_]/g, '').slice(0, 48)
        });
        return NextResponse.json({
            error: error instanceof SyntaxError ? 'Invalid workforce observation' : status === 503 ? 'Workspace handoff temporarily unavailable; retry shortly' : error.message,
            ...(status === 503 ? { retryable: true } : {})
        }, { status, headers: { 'Cache-Control': 'no-store', ...(status === 503 ? { 'Retry-After': '30' } : {}) } });
    }
}
export async function POST(request: NextRequest) {
    return handleRequest(request, (db, signal) => postHandoff(request, db, signal));
}
async function postHandoff(request: NextRequest, db: HandoffDb, signal: AbortSignal) {
        const raw = await request.text(); if (Buffer.byteLength(raw) > 2000000) return NextResponse.json({ error: 'Workforce observation batch too large' }, { status: 413 });
        const body = JSON.parse(raw);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return NextResponse.json({ error: 'Invalid workforce observation' }, { status: 400 });
        await connectedVeoTenant(body.tenant_id, db);
        if (body.resource === 'telegram_pairing_issue') {
            if (!/^[a-f0-9]{48}$/.test(body.code || '') || !Number.isSafeInteger(body.telegram_user_id) || body.telegram_user_id <= 0 || !Number.isSafeInteger(body.chat_id) || body.chat_id >= 0 || (body.username != null && (typeof body.username !== 'string' || !/^[A-Za-z0-9_]{1,32}$/.test(body.username)))) return NextResponse.json({ error: 'Invalid Telegram pairing request' }, { status: 400 });
            const approved = (process.env.VEO_APPROVED_TELEGRAM_CHAT_IDS || '').split(',').map(v => v.trim());
            if (!approved.includes(String(body.chat_id))) return NextResponse.json({ error: 'Choose an approved VEO group' }, { status: 403 });
            const verified = await (await import('@/lib/veo-jaucian')).jaucianRead(body.tenant_id, { resource: 'identity', chat_id: String(body.chat_id), user_id: String(body.telegram_user_id) }, signal);
            signal.throwIfAborted();
            if (verified.verified !== true || Number(verified.user_id) !== body.telegram_user_id || Number(verified.chat_id) !== body.chat_id) return NextResponse.json({ error: 'Telegram membership could not be verified' }, { status: 403 });
            const result = await db.rpc('veo_issue_telegram_pairing', { p_tenant: body.tenant_id, p_hash: createHash('sha256').update(body.code).digest('hex'), p_telegram: body.telegram_user_id, p_chat: body.chat_id, p_username: body.username || null });
            if (isSupabaseUnavailable(result.error)) throw result.error;
            if (result.error) return NextResponse.json({ error: 'Could not issue a pairing code' }, { status: result.error.code === '23505' ? 409 : 400 });
            return NextResponse.json({ ok: true, tenant_id: body.tenant_id, ...result.data }, { headers: { 'Cache-Control': 'no-store' } });
        }
        if (body.resource === 'telegram_link') {
            if (!/^[a-f0-9]{48}$/.test(body.code || '') || !Number.isSafeInteger(body.telegram_user_id) || body.telegram_user_id <= 0 || !Number.isSafeInteger(body.chat_id) || body.chat_id >= 0) return NextResponse.json({ error: 'Invalid Telegram link' }, { status: 400 });
            const approved = (process.env.VEO_APPROVED_TELEGRAM_CHAT_IDS || '').split(',').map(v => v.trim());
            if (!approved.includes(String(body.chat_id))) return NextResponse.json({ error: 'Choose an approved VEO group' }, { status: 403 });
            const verified = await (await import('@/lib/veo-jaucian')).jaucianRead(body.tenant_id, { resource: 'identity', chat_id: String(body.chat_id), user_id: String(body.telegram_user_id) }, signal);
            signal.throwIfAborted();
            if (verified.verified !== true || Number(verified.user_id) !== body.telegram_user_id || Number(verified.chat_id) !== body.chat_id) return NextResponse.json({ error: 'Telegram membership could not be verified' }, { status: 403 });
            const result = await db.rpc('veo_confirm_telegram_link', { p_tenant: body.tenant_id, p_hash: createHash('sha256').update(body.code).digest('hex'), p_telegram: body.telegram_user_id, p_chat: body.chat_id, p_username: verified.username || null });
            if (isSupabaseUnavailable(result.error)) throw result.error;
            if (result.error) return NextResponse.json({ error: result.error.code === '23505' ? 'A different Telegram identity is already linked; ask your supervisor to review it' : 'Link code expired or already used; create a new code in your VEO profile' }, { status: result.error.code === '23505' ? 409 : 400 });
            return NextResponse.json({ ok: true, tenant_id: body.tenant_id, ...result.data }, { headers: { 'Cache-Control': 'no-store' } });
        }
        if(body.resource==='intake'&&['video_pending','video_render','video_ack'].includes(body.action)){
            const pages=productionPages().filter(uuid);
            if(process.env.VEO_VIDEO_PROVIDER!=='hosted_studio'||!pages.length||!videoStage('assignment'))return NextResponse.json({ok:true,tenant_id:body.tenant_id,items:[]});
            const chats=(process.env.VEO_APPROVED_TELEGRAM_CHAT_IDS||'').split(',').map(s=>s.trim());
            const id=body.data?.notice_id,ack=body.data?.message_id;
            const pending=body.action==='video_pending',acknowledging=body.action==='video_ack';
            if(!pending&&(!uuid(id)||!Number.isSafeInteger(body.chat_id)||!chats.includes(String(body.chat_id))||
                (acknowledging&&(!Number.isSafeInteger(ack)||ack<=0))))return NextResponse.json({error:'Invalid production notice'}, {status:400});
            const result=await db.rpc('veo_video_notices',{p_tenant:body.tenant_id,p_pages:pages,p_id:pending?null:id,p_chat:pending?null:body.chat_id,p_ack:acknowledging?ack:null});
            if(result.error)throw Error('Production notice unavailable');
            if(acknowledging)return NextResponse.json({ok:true,tenant_id:body.tenant_id,acknowledged:result.data?.acknowledged===true});
            const items=result.data.filter((r:any)=>chats.includes(String(r.chat_id))&&Number.isSafeInteger(r.telegram_user_id));
            if(pending)return NextResponse.json({ok:true,tenant_id:body.tenant_id,items});
            const item=items.find((r:any)=>r.telegram_user_id===body.telegram_user_id&&r.notice_id===id);
            if(!item)return NextResponse.json({error:'Production notice is no longer current.'},{status:409});
            const titles:Record<string,string>={playback:'Verify the private video and QA report before sending the preview.',final:'Client approved the video. Review the balance and choose how to release the outputs.',staff:'Client approved the script. Open the Close Deal form.',uploads:'Check the raw media in the Close Deal form.',failed:'Production needs staff review.'};
            return NextResponse.json({ok:true,tenant_id:body.tenant_id,...item,text:(item.reminder?'Reminder · ':'')+'VEO video '+item.ref+' · '+titles[item.phase]});
        }
        if (body.resource === 'intake') {
            if (Buffer.byteLength(raw) > 20000) return NextResponse.json({ error: 'Intake request too large' }, { status: 413 });
            if (['render_notice', 'ack_notice', 'ack_offer'].includes(body.action)) {
                const id = body.data?.notice_id || body.data?.offer_id;
                const approved = (process.env.VEO_APPROVED_TELEGRAM_CHAT_IDS || '').split(',').map(v => v.trim());
                if (!uuid(id) || !Number.isSafeInteger(body.chat_id) || !approved.includes(String(body.chat_id))) return NextResponse.json({ error: 'Invalid notification context' }, { status: 400 });
                if (body.action !== 'render_notice' && (!Number.isSafeInteger(body.data?.message_id) || body.data.message_id <= 0)) return NextResponse.json({ error: 'Invalid Telegram acknowledgment' }, { status: 400 });
                if (body.action === 'ack_offer' && body.data.sent_at !== undefined && (typeof body.data.sent_at !== 'string' || !Number.isFinite(Date.parse(body.data.sent_at)))) return NextResponse.json({ error: 'Invalid Telegram delivery time' }, { status: 400 });
                const result = await db.rpc(body.action === 'render_notice' ? 'veo_intake_notice' : body.action === 'ack_notice' ? 'veo_ack_intake_notice' : 'veo_ack_intake_offer', {
                    p_tenant: body.tenant_id, ...(body.action === 'ack_offer' ? { p_offer: id } : { p_notice: id }), p_chat: body.chat_id,
                    ...(body.action === 'render_notice' ? {} : { p_message: body.data.message_id }),
                    ...(body.action === 'ack_offer' && body.data.sent_at && Number.isFinite(Date.parse(body.data.sent_at)) ? { p_sent_at: new Date(body.data.sent_at).toISOString() } : {})
                });
                if (result.error) return NextResponse.json({ error: 'Notification state unavailable' }, { status: 503 });
                if (body.action === 'render_notice' && !result.data) return NextResponse.json({ error: 'Inquiry or group access changed' }, { status: 409 });
                return NextResponse.json({ ok: true, tenant_id: body.tenant_id, ...(body.action === 'render_notice' ? result.data : { acknowledged: result.data }) }, { headers: { 'Cache-Control': 'no-store' } });
            }
            if (body.action === 'pending') {
                const [pending, notices] = await Promise.all([db.rpc('veo_telegram_intake_pending', { p_tenant: body.tenant_id }), db.rpc('veo_intake_notice_pending', { p_tenant: body.tenant_id })]);
                if (pending.error || notices.error) throw Object.assign(new Error('Assignment notifications unavailable'), { status: 503, cause: pending.error || notices.error });
                return NextResponse.json({ ok: true, tenant_id: body.tenant_id, offers: pending.data, notices: notices.data }, { headers: { 'Cache-Control': 'no-store' } });
            }
            if (!['ready', 'busy', 'pool', 'offers', 'assigned', 'reassign', 'callback', 'render', 'render_offer'].includes(body.action) || !Number.isSafeInteger(body.telegram_user_id) || body.telegram_user_id <= 0 || !Number.isSafeInteger(body.chat_id) || body.chat_id >= 0) return NextResponse.json({ error: 'Invalid Telegram assignment context' }, { status: 400 });
            const data = body.data || {};
            if (body.action === 'render_offer' ? !uuid(data.offer_id) : !uuid(data.request_id)) return NextResponse.json({ error: 'Invalid assignment request reference' }, { status: 400 });
            if (body.action === 'callback' && !uuid(data.token_id)) return NextResponse.json({ error: 'Invalid assignment button' }, { status: 400 });
            const result = await db.rpc('veo_telegram_intake', { p_tenant: body.tenant_id, p_telegram: body.telegram_user_id, p_chat: body.chat_id, p_action: body.action, p_data: { request_id: data.request_id, offer_id: data.offer_id, token_id: data.token_id } });
            if (isSupabaseUnavailable(result.error)) throw result.error;
            if (result.error) return NextResponse.json({ error: ['42501', 'P0001', '23514'].includes(result.error.code) ? result.error.message : 'Assignment could not be updated; refresh the menu' }, { status: result.error.code === '42501' ? 403 : result.error.code === '57014' ? 503 : 400 });
            return NextResponse.json({ ok: true, tenant_id: body.tenant_id, ...result.data }, { headers: { 'Cache-Control': 'no-store' } });
        }
        if (body.resource !== 'workforce') return NextResponse.json({ error: 'Unknown resource' }, { status: 400 });
        const result = await db.rpc('veo_apply_telegram_observations', { p_tenant: body.tenant_id, p_payload: body });
        if (result.error) return NextResponse.json({ error: 'Workforce reconciliation unavailable' }, { status: 503 });
        return NextResponse.json({ ok: true, ...result.data }, { headers: { 'Cache-Control': 'no-store' } });
}
export async function GET(request: NextRequest) {
    return handleRequest(request, db => getHandoff(request, db));
}
async function getHandoff(request: NextRequest, db: HandoffDb) {
    const notice = request.nextUrl.searchParams.get('incentive_notice');
    if (notice) {
        if (!uuid(notice)) return NextResponse.json({ error: 'Invalid notice' }, { status: 400 });
        const result = await db.rpc('veo_incentive_notice', { p_id: notice });
        if (result.error) return NextResponse.json({ error: 'Notice temporarily unavailable' }, { status: 503 });
        return NextResponse.json(result.data || { error: 'Team Telegram route is not ready' }, { status: result.data ? 200 : 409, headers: { 'Cache-Control': 'no-store' } });
    }
    const resource = request.nextUrl.searchParams.get('resource');
    if (resource) {
        if (resource !== 'directory') return NextResponse.json({ error: 'Invalid resource' }, { status: 400 });
        try {
            return NextResponse.json(await veoDirectory(request.nextUrl.searchParams.get('tenant_id') || '', db), { headers: { 'Cache-Control': 'no-store' } });
        } catch (error: any) { return NextResponse.json({ error: error.message }, { status: error.status || 503 }); }
    }
    const reportDate = request.nextUrl.searchParams.get('report_date');
    if (reportDate) {
        const tenant = request.nextUrl.searchParams.get('tenant_id');
        if (!uuid(tenant) || !/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) return NextResponse.json({ error: 'Invalid report' }, { status: 400 });
        try { await connectedVeoTenant(tenant, db); }
        catch (error: any) { return NextResponse.json({ error: error.message }, { status: error.status || 503 }); }
        const result = await db.rpc(request.nextUrl.searchParams.get('include_operations') === '1' ? 'veo_operations_report' : 'veo_jaucian_report', { p_tenant: tenant, p_day: reportDate });
        return NextResponse.json(result.error ? { error: 'Report unavailable' } : result.data, { status: result.error ? 503 : 200, headers: { 'Cache-Control': 'no-store' } });
    }
    const id = request.nextUrl.searchParams.get('submission_id');
    if (!uuid(id)) return NextResponse.json({ error: 'Invalid submission' }, { status: 400 });
    // The source worker refreshes Facebook evidence independently. Keep this
    // retry path bounded and let the database validate the saved evidence.
    const result = await db.rpc('veo_handoff', { p_submission: id });
    if (result.error) return NextResponse.json({ error: 'Eligibility unavailable' }, { status: 503 });
    if (!result.data) {
        const deleted = await db.rpc('veo_submission_receipt_deleted', {p_submission:id});
        if (deleted.error) return NextResponse.json({error:'Submission state unavailable'},{status:503});
        if (deleted.data === true) return NextResponse.json({error:'Receipt deleted; delivery cancelled',code:'RECEIPT_DELETED'},{status:410});
        return NextResponse.json({ error: 'Submission ineligible or expired' }, { status: 409 });
    }
    const s = await db.from('veo_submissions').select('object_path,status,deleted_at').eq('id', id).single();
    if (s.error) return NextResponse.json({ error: 'Submission state unavailable' }, { status: 503 });
    if (!s.data || ['blocked', 'expired'].includes(s.data.status)) return NextResponse.json({ error: 'Submission was blocked or expired; review and re-upload' }, { status: 409 });
    if (s.data.deleted_at) return NextResponse.json({ error: 'Temporary photo was deleted' }, { status: 410 });
    const signed = s.data && await db.storage.from('veo-conversation-submissions').createSignedUrl(s.data.object_path, 60);
    if (signed && isSupabaseUnavailable(signed.error)) throw signed.error;
    if (!signed || signed.error) return NextResponse.json({ error: 'Photo unavailable; re-upload required' }, { status: 410 });
    let evidence_photos;
    if (result.data.deal_review_id) {
        const photos = result.data.evidence_photos;
        if (!Array.isArray(photos) || photos.length !== 3 || new Set(photos.map((p: any) => p.slot)).size !== 3 || photos.some((p: any) => !['stage','payment','order'].includes(p.slot) || typeof p.object_path !== 'string')) return NextResponse.json({ error: 'Review evidence incomplete' }, { status: 409 });
        evidence_photos = await Promise.all(photos.map(async (photo: any) => {
            const link = await db.storage.from('veo-conversation-submissions').createSignedUrl(photo.object_path, 120);
            if (link.error || !link.data?.signedUrl) throw new Error('Review photo unavailable');
            return { slot: photo.slot, photo_url: link.data.signedUrl };
        }));
    }
    return NextResponse.json({ ...result.data, ...(evidence_photos ? { evidence_photos } : {}), photo_url: signed.data.signedUrl }, { headers: { 'Cache-Control': 'no-store' } });
}
