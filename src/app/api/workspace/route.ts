import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { getSupabaseAdmin } from '@/lib/supabase';
import { createWorkspaceAccount, workspaceAction, workspaceScope, uuid, philippineDate, passwordHash } from '@/lib/veo-workspace';
import { parseMoneyMinor } from '@/lib/contact-profile-evidence';
import { jaucianRead, verifyWorkerMapping } from '@/lib/veo-jaucian';
import { readVeoReport, readVeoRpc } from '@/lib/veo-report-read';
import { loadVeoAccountDirectory } from '@/lib/veo-account-directory';
import { readTeamPages } from '@/lib/veo-team-pages';
import { isSupabaseUnavailable } from '@/lib/supabase-errors';
import { customerFinancials } from '@/lib/veo-customer-shards.mjs';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;
const errorResponse = (error: any) => {
    if (error.code === 'TEAM_SAVE_UNCONFIRMED') return NextResponse.json({ error: error.message }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    const unavailable = isSupabaseUnavailable(error) || error.status === 503;
    return NextResponse.json({ error: unavailable ? 'Workspace report is temporarily unavailable. Retry shortly.' : error.message || 'Workspace unavailable' },
        { status: unavailable ? 503 : error.status || 400, headers: { 'Cache-Control': 'no-store', ...(unavailable ? { 'Retry-After': '30' } : {}) } });
};
async function actor(request: NextRequest) {
    const session = await getSessionFromRequest(request);
    if (!session?.user?.id) throw Object.assign(new Error('Sign in required'), { status: 401 });
    const scope = await workspaceScope(session.user.id, request);
    if (!scope?.launch_at) throw Object.assign(new Error('Workspace launch is pending'), { status: 403 });
    return scope;
}
export async function GET(request: NextRequest) {
    try {
        const scope = await actor(request), db = getSupabaseAdmin(undefined, request.nextUrl.searchParams.get('view') === 'accounts' ? 'interactive' : 'default');
        const day = request.nextUrl.searchParams.get('date') || philippineDate();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid date');
        if (day < philippineDate(new Date(scope.launch_at!)) || day > philippineDate()) throw new Error('Choose a Philippine work date from launch through today');
        const contactId = request.nextUrl.searchParams.get('contact_id');
        if (contactId) {
            const contact = await db.from('contacts').select('id,page_id,name,psid,pipeline_stage').eq('id', contactId).maybeSingle();
            if (contact.error) throw Object.assign(contact.error, { status: isSupabaseUnavailable(contact.error) ? 503 : 400 });
            if (!contact.data || !scope.page_ids.includes(contact.data.page_id)) throw Object.assign(new Error('Forbidden'), { status: 403 });
            const profile = await db.rpc('veo_profile_detail_access', { p_actor: scope.user_id, p_contact: contactId });
            if (profile.error || !Array.isArray(profile.data?.branch_worker_ids)) throw Object.assign(new Error('Contact financial history unavailable'), { status: profile.error?.code === '42501' ? 403 : 503 });
            const workers = profile.data.branch_worker_ids;
            const routed = process.env.VEO_CUSTOMER_SHARDS_ENABLED === 'true'
                ? await customerFinancials(db,scope,contact.data,workers,request.signal) : null;
            const [details, orders, legacy, closedDeals] = await Promise.all([
                db.from('veo_contact_details').select('*').eq('contact_id', contactId).maybeSingle(),
                routed ? {data:routed.orders,error:null} : db.from('veo_order_facts').select('*').eq('contact_id', contactId).in('seller_id', workers),
                db.rpc('get_contact_finance_records', { p_page_id: contact.data.page_id, p_contact_id: contactId }),
                routed ? {data:routed.closedDeals,error:null} : db.from('veo_closed_deals').select('id,order_id,amount_minor,currency,occurred_at,verified_payment_id,seller_id').eq('contact_id', contactId).is('voided_at', null).in('seller_id', workers)
            ]);
            if (details.error || orders.error || legacy.error || closedDeals.error) throw Object.assign(new Error('Contact financial history unavailable'), { status: 503 });
            const payments = routed ? {data:routed.payments,error:null} : orders.data?.length ? await db.from('veo_payments').select('*').in('order_id', orders.data.map(o => o.id)).order('occurred_at') : { data: [], error: null };
            if (payments.error) throw Object.assign(new Error('Payment history unavailable'), { status: 503 });
            const sellerIds = [...new Set((orders.data || []).map(o => o.seller_id))];
            const sellers = sellerIds.length ? await db.from('users').select('id,name').in('id', sellerIds) : { data: [], error: null };
            if (sellers.error) throw Object.assign(new Error('Seller identities unavailable'), { status: 503 });
            const names = new Map((sellers.data || []).map(s => [s.id, s.name]));
            const ltv: Record<string, number> = {};
            const retainedPayments = (legacy.data?.payments || []).filter((p: any) => scope.role === 'owner' || workers.includes(p.verified_by));
            for (const p of retainedPayments) if (!p.voided_at) ltv[p.currency] = (ltv[p.currency] || 0) + Number(p.amount_minor) * (p.kind === 'refund' ? -1 : 1);
            for (const o of orders.data || []) ltv[o.currency] = (ltv[o.currency] || 0) + Number(o.paid_minor);
            // Shared-page contacts are shared; personal order attribution stays visible on the contact profile.
            return NextResponse.json({ contact: contact.data, details: details.data, orders: (orders.data || []).map(o => ({ ...o, seller_name: names.get(o.seller_id) || null })), payments: payments.data, closed_deals: closedDeals.data || [], lifetime_value: ltv,
                coverage: (retainedPayments.length ? 'Verified retained payments plus payments recorded since launch' : `Recorded since launch (${scope.launch_at}); earlier financial history is unavailable`) + (scope.role === 'owner' ? '' : '. Financial history is limited to your seller branch; other branches are excluded.') }, { headers: { 'Cache-Control': 'no-store' } });
        }
        const params = request.nextUrl.searchParams, page = params.get('page_id');
        const offset = Number(params.get('offset') || 0), view = params.get('view') || 'dashboard', search = params.get('search') || '';
        if ((page && !uuid(page)) || !Number.isSafeInteger(offset) || offset < 0 || offset > 10000000 || search.length > 200 ||
            !['dashboard', 'clients', 'closed', 'done', 'salary', 'accounts', 'sync'].includes(view)) throw new Error('Invalid order filters');
        const includeOrders = ['closed', 'done'].includes(view);
        if (view === 'sync') {
            const health = await readVeoRpc(db, 'veo_collection_status', { p_actor: scope.user_id });
            if (health.error) throw Object.assign(Error('Collection health is temporarily unavailable'), { status: 503 });
            return NextResponse.json({ scope, accounts: [], tomorrow: [], orders: [], salary: [], submissions: [], sync: health.data || [], teams: [], capacity: null }, { headers: { 'Cache-Control': 'no-store' } });
        }
        if (view === 'accounts') {
            const [accounts, teamPages] = await Promise.all([loadVeoAccountDirectory(db, scope), readTeamPages(db, scope)]);
            return NextResponse.json({ scope, accounts, teamPages, tomorrow: [], orders: [], salary: [], submissions: [], sync: [], teams: [], capacity: null }, { headers: { 'Cache-Control': 'no-store' } });
        }
        const includeCapacity = view === 'capacity' || view === 'dashboard';
        // Both reports refresh shared planning rows and perform substantial
        // aggregation. Running them together competes for the same database
        // resources and can time out even when each succeeds independently.
        const dashboard = await readVeoRpc(db, 'veo_dashboard_summary', { p_actor: scope.user_id, p_day: day });
        if (dashboard.error) throw dashboard.error;
        const orders = includeOrders ? await readVeoRpc(db, 'veo_orders_page', { p_actor: scope.user_id, p_day: day, p_view: view, p_page: page, p_search: search, p_offset: offset, p_limit: 50 }) : { data: null, error: null };
        if (orders.error) throw orders.error;
        const capacity = includeCapacity ? await readVeoRpc(db, 'veo_team_capacity', { p_actor: scope.user_id, p_day: day }) : { data: null, error: null };
        if (capacity.error) throw capacity.error;
        return NextResponse.json({ ...dashboard.data, orders: orders.data?.orders || [], ...(orders.data ? { order_page: orders.data } : {}), capacity: capacity.data }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) { return errorResponse(error); }
}
export async function POST(request: NextRequest) {
    try {
        if (request.headers.get('origin') !== request.nextUrl.origin) throw Object.assign(new Error('Same-origin request required'), { status: 403 });
        const scope = await actor(request);
        if (request.headers.get('content-type')?.includes('multipart/form-data')) throw new Error('Submit through Receipts after checking the Facebook requirements');
        const body = await request.json(), action = body.action;
        const db = ['member_supervisor', 'recover_account_login', 'password'].includes(action)
            ? getSupabaseAdmin(undefined, 'team') : getSupabaseAdmin();
        if (action === 'assign_pages') {
            if (!uuid(body.user_id) || !Array.isArray(body.page_ids) || !body.page_ids.every(uuid)) {
                throw new Error('Choose a member and review the Page list before saving.');
            }
            if (scope.role === 'member' || body.user_id === scope.user_id || !scope.worker_ids?.includes(body.user_id)) {
                return NextResponse.json({ error: 'Choose someone on your team.' }, { status: 403 });
            }
            // A replacement can revoke descendant access. Check for stale or
            // incomplete forms first. The RPC still enforces the hierarchy.
            const expected = body.expected_page_ids;
            const conflict = () => NextResponse.json({ error: 'Page access changed or is incomplete. Refresh Accounts & Teams before saving.' }, { status: 409 });
            if (!Array.isArray(expected) || !expected.every(uuid)) return conflict();
            const current = await readVeoReport(signal => getSupabaseAdmin(signal, 'interactive')
                .from('user_pages').select('page_id', {count:'exact'}).eq('user_id', body.user_id), 12000);
            if (current.error || !Array.isArray(current.data)) throw Object.assign(Error('Page list unavailable'), { status: 503 });
            const visible = new Set(scope.page_ids);
            const expectedIds = new Set(expected);
            if (expectedIds.size !== expected.length || current.count !== current.data.length || current.data.length !== expectedIds.size ||
                current.data.some((p: {page_id:string}) => !visible.has(p.page_id) || !expectedIds.has(p.page_id))) return conflict();
            return NextResponse.json({ saved: await workspaceAction(scope.user_id, action, {
                user_id: body.user_id, page_ids: [...new Set(body.page_ids)], request_id: body.request_id
            }) });
        }
        if (action === 'member_supervisor') {
            if (!['owner', 'team_leader'].includes(scope.role)) return NextResponse.json({ error: 'Owner or Team Leader access required' }, { status: 403 });
            if (![body.user_id, body.parent_id, body.expected_parent_id].every(uuid)) throw new Error('Choose the member and current and new supervisors');
            const result = await db.rpc('veo_change_member_supervisor', { p_actor: scope.user_id, p_user: body.user_id, p_parent: body.parent_id, p_expected_parent: body.expected_parent_id });
            if (result.error) {
                if (isSupabaseUnavailable(result.error)) throw Object.assign(new Error('Supervisor save could not be confirmed. Refresh Accounts to check the current supervisor before retrying.'), { status: 503 });
                throw Object.assign(new Error(result.error.message || 'Could not change supervisor'), { status: result.error.code === '42501' ? 403 : ['40001', '23505'].includes(result.error.code) ? 409 : 400 });
            }
            return NextResponse.json({ saved: result.data }, { headers: { 'Cache-Control': 'no-store' } });
        }
        if (action === 'recover_account_login') {
            if (scope.role !== 'owner') return NextResponse.json({ error: 'Owner access required' }, { status: 403 });
            if (!uuid(body.user_id) || typeof body.email !== 'string' || body.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()) || typeof body.password !== 'string' || !body.password) throw new Error('Account, email and new password are required');
            const result = await db.rpc('veo_recover_account_login', { p_actor: scope.user_id, p_user: body.user_id, p_email: body.email.trim().toLowerCase(), p_password_hash: await passwordHash(body.password) });
            if (result.error) throw Object.assign(new Error(result.error.code === '23505' ? 'This email belongs to another account' : 'Could not configure account sign-in'), { status: result.error.code === '42501' ? 403 : 400 });
            return NextResponse.json({ saved: result.data }, { headers: { 'Cache-Control': 'no-store' } });
        }
        if (action === 'attendance') throw new Error('Answer Jaucian’s Telegram poll for active tomorrow. The workspace reads verified poll votes.');
        if (action === 'create_account') return NextResponse.json({ saved: await createWorkspaceAccount(scope.user_id, body) }, { status: 201 });
        if (action === 'password') {
            const target = body.user_id || scope.user_id;
            if (!uuid(target)) throw new Error('Choose an account');
            const result = await db.rpc('veo_set_account_password', { p_actor: scope.user_id, p_user: target, p_password_hash: await passwordHash(body.password) });
            if (result.error) throw Object.assign(new Error(result.error.message || 'Could not change password'), { status: result.error.code === '42501' ? 403 : 400 });
            return NextResponse.json({ saved: result.data }, { headers: { 'Cache-Control': 'no-store' } });
        }
        if (action === 'mapping' && scope.role !== 'owner') throw Object.assign(new Error('Owner access required'), { status: 403 });
        if (action === 'mapping' && body.team_id) {
            if (body.thread_id === '') body.thread_id = null;
            const destinations = (process.env.VEO_APPROVED_TELEGRAM_CHAT_IDS || '').split(',').map(v => v.trim());
            if (!destinations.includes(String(body.chat_id))) throw new Error('Choose an approved VEO Telegram destination');
            const directory = await jaucianRead(scope.tenant_id);
            if (!directory.groups?.some((g: any) => String(g.chat_id) === String(body.chat_id))) throw new Error('Choose a currently approved active Jaucian VEO group');
        }
        if (action === 'mapping' && !body.team_id) {
            const verified = await verifyWorkerMapping(scope.tenant_id, body.user_id, body.telegram_user_id, body.chat_id);
            const r = await db.rpc('veo_map_staff_telegram', { p_actor: scope.user_id, p_user: body.user_id, p_telegram: Number(verified.user_id), p_chat: Number(verified.chat_id) });
            if (r.error) throw Object.assign(new Error(r.error.message), { status: r.error.code === '42501' ? 403 : 400 });
            return NextResponse.json({ saved: r.data });
        }
        if (action === 'order') throw new Error('Create the order in Facebook Business Suite, then use Fetch Facebook orders in Receipts.');
        if (action === 'import_business_order' && (!uuid(body.business_order_id) || !uuid(body.seller_id) || !['new', 'existing'].includes(body.deal_mode) || body.deal_mode === 'existing' && !uuid(body.closed_deal_id) || body.deal_mode === 'new' && body.closed_deal_id)) throw new Error('Choose a Facebook order, seller and New deal or existing Closed Deal');
        if (action === 'payment') body.amount_minor = body.settle_done === true && /^0(?:\.0{1,2})?$/.test(String(body.amount).trim()) ? 0 : parseMoneyMinor(body.amount);
        if (!['import_business_order', 'payment', 'attribution', 'attendance', 'contact', 'mapping', 'staff_delete', 'claim_client', 'fulfillment', 'client_assignment', 'attendance_today'].includes(action)) throw new Error('Unknown action');
        const saved = await workspaceAction(scope.user_id, action, body);
        return NextResponse.json({ saved });
    } catch (error) {
        return errorResponse(error);
    }
}
