import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { workspaceScope, uuid } from '@/lib/veo-workspace';
import { getSupabaseAdmin } from '@/lib/supabase';
import { dealChecked } from '@/lib/veo-deal-review';

export const dynamic = 'force-dynamic';
const reply = (body: any, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const date = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
async function access(r: NextRequest) {
    const session = await getSessionFromRequest(r);
    if (!session?.user?.id) throw Object.assign(Error('Sign in required'), { status: 401 });
    const scope = await workspaceScope(session.user.id, r);
    if (!scope?.launch_at || !['owner', 'team_leader', 'manager'].includes(scope.role)) throw Object.assign(Error('Supervisor access required'), { status: 403 });
    return scope;
}
export async function GET(r: NextRequest) {
    try {
        const a = await access(r), worker = r.nextUrl.searchParams.get('worker_id'), day = r.nextUrl.searchParams.get('date');
        if (!uuid(worker) || !date(day)) throw Error('Choose an employee and a valid Philippine date');
        return reply(dealChecked(await getSupabaseAdmin().rpc('veo_daily_settings_context', { p_actor: a.user_id, p_worker: worker, p_day: day })));
    } catch (e: any) { return reply({ error: e.message }, e.status || 400); }
}
export async function POST(r: NextRequest) {
    try {
        if (r.headers.get('origin') !== r.nextUrl.origin) return reply({ error: 'Same-origin request required' }, 403);
        const a = await access(r), b = await r.json();
        if (!b || !uuid(b.worker_id) || !date(b.date) || !uuid(b.request_id) || !Number.isSafeInteger(b.expected_version) || b.expected_version < 0 ||
            !(b.quota === null || Number.isInteger(b.quota) && b.quota >= 0 && b.quota <= 10000) ||
            !(b.percent === null || Number.isInteger(b.percent) && b.percent >= 0 && b.percent <= 100) ||
            typeof b.reason !== 'string' || b.reason.trim().length < 3 || b.reason.length > 500) throw Error('Enter a quota from 0 to 10000, a whole percentage from 0 to 100, and a reason');
        return reply(dealChecked(await getSupabaseAdmin().rpc('veo_save_daily_settings', {
            p_actor: a.user_id, p_worker: b.worker_id, p_day: b.date, p_quota: b.quota, p_percent: b.percent,
            p_reason: b.reason.trim(), p_expected: b.expected_version, p_request: b.request_id
        })));
    } catch (e: any) { return reply({ error: e.message }, e.status || 400); }
}
