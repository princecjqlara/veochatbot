import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase';
import { recoverMissingChatbotMessages } from '@/lib/chatbot-inbound-recovery';
import { processOneMessagingAutoTagPage } from '@/lib/messaging-auto-tag-worker';
import { processChatbotContinuationReviews } from '@/lib/chatbot-continuation';
import { processDueChatbotFollowUps } from '@/lib/chatbot-follow-ups';
import { isSupabaseUnavailable } from '@/lib/supabase-errors';
import { requireStorageForOptionalWork } from '@/lib/veo-storage-health';
import { runBackgroundJob } from '@/lib/background-run';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/** Vercel schedules this independently of the external campaign worker. */
export async function GET(request: NextRequest) {
    const secret = process.env.CRON_SECRET;
    if (!secret) return NextResponse.json({ error: 'CRON_SECRET is not configured' }, { status: 503 });
    if (request.headers.get('authorization') !== `Bearer ${secret}`) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (process.env.VEO_WORKSPACE_ENABLED === 'true' && process.env.VEO_CHATBOT_ENABLED !== 'true') {
        // Recheck a disabled feature periodically without spending a function
        // invocation every minute. Enabled follow-ups retain their minute tick.
        return NextResponse.json({ success: true, skipped: true, reason: 'workspace_mode' },
            { headers: { 'Retry-After': '300', 'Cache-Control': 'no-store' } });
    }
    const db = getSupabaseAdmin();
    try {
        if (process.env.VEO_WORKSPACE_ENABLED === 'true') await requireStorageForOptionalWork(db);
        const result = await runBackgroundJob('chatbot', () => processChatbotSchedule(), process.env.VEO_WORKSPACE_ENABLED === 'true' ? db : undefined);
        return result instanceof NextResponse ? result : NextResponse.json({ success: true, ...result });
    } catch {
        return NextResponse.json({ success: false, deferred: true, retryable: true, reason: 'database_recovery', error: 'Scheduled chatbot work will retry after database recovery.' }, { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } });
    }
}
async function processChatbotSchedule() {
    const results: Record<string, unknown> = {};
    let success = true;
    const run = async (name: string, operation: () => Promise<unknown>) => {
        try {
            const result = await operation();
            results[name] = result;
            if (result && typeof result === 'object' && 'failed' in result && result.failed) success = false;
        } catch (error) {
            success = false;
            results[name] = { failed: true, retryable: true };
            if (isSupabaseUnavailable(error)) console.warn('[CHATBOT_CRON] ' + name + ' deferred: Supabase unavailable');
            else console.error('[CHATBOT_CRON] ' + name + ' failed:', error);
        }
    };
    // Webhooks collect live messages. A missed-message safety scan does not
    // need to reread three Facebook inboxes on every minute's follow-up tick.
    if (process.env.VEO_WORKSPACE_ENABLED !== 'true' || Math.floor(Date.now() / 60000) % 5 === 0) {
        await run('inboundRecovery', () => recoverMissingChatbotMessages());
    } else results.inboundRecovery = { skipped: true, reason: 'recovery_scan_not_due' };
    // Refresh staff handoffs before any scheduled continuation or follow-up.
    // Each actual delivery also rechecks the saved and live Messenger guards.
    await run('messagingAutoTag', () => processOneMessagingAutoTagPage({ chatbotOnly: true }));
    await run('intakeReviews', () => processChatbotContinuationReviews({ limit: 2 }));
    await run('chatbotFollowUps', () => processDueChatbotFollowUps({ supabase: getSupabaseAdmin(), limit: 20 }));
    return NextResponse.json({ success, ...results }, { status: success ? 200 : 503, headers: success ? {} : { 'Retry-After': '60' } });
}
