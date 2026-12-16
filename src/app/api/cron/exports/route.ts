import { rejectUnauthorizedCron } from '@/lib/cron-auth';
import { NextRequest, NextResponse } from 'next/server';
import { requireStorageForOptionalWork } from '@/lib/veo-storage-health';
import { getSupabaseAdmin } from '@/lib/supabase';
import {
    CONVERSATION_EXPORT_BUCKET,
    processConversationExportQueue
} from '@/lib/conversation-export-jobs';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

async function removeExpiredExports() {
    const supabase = getSupabaseAdmin();
    const cutoff = new Date().toISOString();
    const stale = new Date(Date.now() - 6 * 60_000).toISOString();
    const { data: expired, error } = await supabase
        .from('conversation_export_jobs')
        .select('id, created_by, storage_prefix')
        .lt('expires_at', cutoff)
        .or(`claimed_at.is.null,claimed_at.lt.${stale}`)
        .order('expires_at')
        .limit(10);
    if (error) throw error;
    let removed = 0;
    for (const job of expired || []) {
        if (!job.id || !job.created_by || job.storage_prefix !== job.created_by + '/' + job.id) {
            throw new Error('Export cleanup scope changed');
        }
        // A failed checkpoint can leave more files than chunk_count records.
        // Drain one bounded page, then verify emptiness before removing metadata.
        const bucket = supabase.storage.from(CONVERSATION_EXPORT_BUCKET);
        const list = () => bucket.list(job.storage_prefix, { limit: 100 });
        const files = await list();
        if (files.error || !files.data || files.data.some(f => !/^chunk-\d{6,}\.csv$/.test(f.name))) {
            throw new Error('Export cleanup list unavailable');
        }
        if (files.data.length) {
            const result = await bucket.remove(files.data.map(f => job.storage_prefix + '/' + f.name));
            if (result.error) throw new Error('Export cleanup will retry');
            const remaining = await list();
            if (remaining.error || !remaining.data) throw new Error('Export cleanup verification unavailable');
            if (remaining.data.length) continue;
        }
        const deleted = await supabase.from('conversation_export_jobs').delete()
            .eq('id', job.id).eq('storage_prefix', job.storage_prefix).lt('expires_at', cutoff)
            .or(`claimed_at.is.null,claimed_at.lt.${stale}`).select('id').maybeSingle();
        if (deleted.error) throw new Error('Export cleanup checkpoint unavailable');
        if (deleted.data) removed++;
    }
    return removed;
}

export async function GET(request: NextRequest) {
    const denied = rejectUnauthorizedCron(request);
    if (denied) return denied;
    try {
        const removedExpired = await removeExpiredExports();
        if (process.env.VEO_WORKSPACE_ENABLED === 'true') {
            try { await requireStorageForOptionalWork(getSupabaseAdmin()); }
            catch {
                return NextResponse.json({ deferred: true, removedExpired, reason: 'database_recovery' },
                    { status: 503, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store' } });
            }
        }
        const results = await processConversationExportQueue({ maxBatches: 10, maxDurationMs: 50_000 });
        return NextResponse.json({ success: true, processed: results.length, removedExpired, results });
    } catch (error) {
        return NextResponse.json({
            error: 'Export worker failed',
            message: error instanceof Error ? error.message : String(error)
        }, { status: 500 });
    }
}
