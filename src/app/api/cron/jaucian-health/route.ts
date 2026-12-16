import { NextRequest, NextResponse } from 'next/server';
import { CJ_OWNER_USER_ID } from '@/config/veo-owner';
import { rejectUnauthorizedCron } from '@/lib/cron-auth';
import { getSupabaseAdmin } from '@/lib/supabase';
import { workspaceEnabled } from '@/lib/veo-workspace';
import { jaucianRead } from '@/lib/veo-jaucian';

export const dynamic = 'force-dynamic';
export const maxDuration = 45;
const report = (body: object, status = 503) =>
    NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

// On-demand operator check only. Use the configured workspace, never a
// caller-supplied tenant. No sync claims, identity changes or delivery.
export async function GET(request: NextRequest) {
    const denied = rejectUnauthorizedCron(request);
    if (denied) return denied;
    if (!workspaceEnabled()) return report({ ok: false, stage: 'workspace_disabled' });
    let stage = 'workspace';
    try {
        const { data, error } = await getSupabaseAdmin(request.signal).from('veo_tenants')
            .select('id,launch_at').eq('owner_id', CJ_OWNER_USER_ID).maybeSingle();
        if (error || !data?.id || !data.launch_at) return report({ ok: false, stage });
        stage = 'jaucian';
        const directory = await jaucianRead(data.id, {}, request.signal);
        if (directory.read_only !== true || !Array.isArray(directory.groups)) return report({ ok: false, stage });
        const reverse = directory.veo_connection;
        const ok = reverse?.ok === true;
        return report({
            ok, stage: ok ? 'connected' : 'reverse_directory',
            delivery_paused: typeof directory.delivery_paused === 'boolean' ? directory.delivery_paused : null,
            groups: directory.groups.length,
            teams: count(reverse?.teams), unmapped_teams: count(reverse?.unmapped_teams),
            unmapped_workers: count(reverse?.unmapped_workers)
        }, ok ? 200 : 503);
    } catch {
        return report({ ok: false, stage });
    }
}
