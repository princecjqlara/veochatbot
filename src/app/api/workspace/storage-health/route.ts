import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { getSupabaseAdmin } from '@/lib/supabase';
import { physicalStorageHeadroom, receiptStorageAvailability } from '@/lib/veo-receipt-capacity';
import { readOwnerCapacity, readStandbyCapacity } from '@/lib/veo-owner-capacity.mjs';
export const dynamic = 'force-dynamic';
const json = (body: any, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
export async function GET(request: NextRequest) {
    try {
        const session = await getSessionFromRequest(request);if (!session?.user?.id) return json({ error: 'Sign in required' }, 401);
        if (session.user.role !== 'owner') return json({ error: 'Owner access required' }, 403);
        const result = await getSupabaseAdmin(request.signal).rpc('veo_owner_storage_health', { p_actor: session.user.id });
        if (result.error || !result.data) return json({ error: 'Database storage health is unavailable' }, result.error?.code === '42501' ? 403 : 503);
        const receipts = receiptStorageAvailability(result.data);
        // A live read can fill a display gap. It never changes the scheduler's
        // checkpoint, growth estimates or permission to start a bulk import.
        const growth = result.data.growth;
        const hosted = growth && result.data.backend !== 'local' && process.env.VEO_LOCAL_BACKEND !== 'true';
        const thirdActive = Boolean(hosted && process.env.VEO_SHARD_03_READS === 'true');
        const contactShards = thirdActive && process.env.VEO_SHARD_02_READS === 'true'
            && process.env.VEO_CUSTOMER_SHARDS_ENABLED === 'true';
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
        const [history, standby] = await Promise.all([
            hosted && !growth.owner_fresh && process.env.VEO_SHARD_02_READS === 'true'
                ? readOwnerCapacity(process.env, signal).catch(() => null) : null,
            hosted && (thirdActive || process.env.VEO_SHARD_03_READS === 'false') && process.env.VEO_SHARD_03_SECRET_KEY
                ? readStandbyCapacity(process.env, signal).catch(() => null) : null
        ]);
        // Match the scheduled Database 2 thresholds for verified live samples.
        const historySample = history && { ...history,
            disk_pressure: physicalStorageHeadroom({ ...history, metrics_fresh: true }) === false };
        const thirdSample = standby && thirdActive ? { ...standby,
            disk_pressure: physicalStorageHeadroom({ ...standby, metrics_fresh: true }) === false } : standby;
        return json({ ...result.data, history_sample: historySample, standby_sample: thirdSample,
            third_active: thirdActive, contact_shards: contactShards,
            receipt_uploads_available: receipts.available, receipt_uploads_reason: receipts.reason });
    } catch { return json({ error: 'Database storage health is unavailable' }, 503); }
}
