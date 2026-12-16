import { requireStorageForOptionalWork } from '@/lib/veo-storage-health';
import { rejectUnauthorizedCron } from '@/lib/cron-auth';
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase';
import { processDueFollowUpAutomationSteps } from '@/lib/workflow-automations';
import { processOneMessagingAutoTagPage } from '@/lib/messaging-auto-tag-worker';
import { processDueChatbotFollowUps } from '@/lib/chatbot-follow-ups';
import { processChatbotContinuationReviews } from '@/lib/chatbot-continuation';
import { recoverMissingChatbotMessages } from '@/lib/chatbot-inbound-recovery';
import { waitUntil } from '@vercel/functions';
import { runScheduledMetaAds } from '@/lib/veo-scheduled-ads';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// GET /api/cron/follow-up-automations - Called by cron-jobs.org every minute.
export async function GET(request: NextRequest) {
    const denied = rejectUnauthorizedCron(request);
    if (denied) return denied;
    const startTime = Date.now();
    let metaAds: Record<string,unknown> = {skipped:true};

    if (process.env.VEO_WORKSPACE_ENABLED === 'true') {
        try {
            await requireStorageForOptionalWork(getSupabaseAdmin());
        } catch {
            return NextResponse.json({ success: false, deferred: true, reason: 'database_recovery' },
                { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } });
        }
        waitUntil(runScheduledMetaAds().then(result => {
            console.info('[META_ADS_EXISTING_CRON]', {complete:result.complete,skipped:!!result.skipped,reason:result.reason||null,attempted:result.reports.filter(r=>!r.skipped).length});
        }).catch(()=>{console.warn('[META_ADS_EXISTING_CRON] Automatic refresh needs retry');}));
        metaAds={accepted:true,interval_minutes:60,trigger:'existing_follow_up_cron'};
    }

    try {
        let inboundRecovery: Record<string, unknown>;
        try {
            inboundRecovery = process.env.VEO_WORKSPACE_ENABLED === 'true' && Math.floor(Date.now() / 60_000) % 5 !== 0
                ? { skipped: true, reason: 'recovery_scan_not_due' } : await recoverMissingChatbotMessages();
        }
        catch (error) {
            inboundRecovery = { failed: true, message: error instanceof Error ? error.message : String(error) };
            console.warn('Messenger inbound recovery needs retry:', error);
        }
        // Sync handoffs on active chatbot Pages before queued messages. A stale
        // token on an unrelated Page must not consume this stop-check slot.
        let messagingAutoTag: Record<string, unknown> = { skipped: true };
        try {
            messagingAutoTag = await processOneMessagingAutoTagPage({ chatbotOnly: true });
        } catch (error) {
            messagingAutoTag = { ok: false, message: error instanceof Error ? error.message : String(error) };
            console.warn('Messaging lead-stage sync failed; delivery still verifies each contact:', error);
        }
        // Reviewed handoffs must be resolved before any chatbot follow-up delivery.
        let intakeReviews: Record<string, unknown>;
        try {
            intakeReviews = await processChatbotContinuationReviews({ limit: 2 });
        } catch (error) {
            intakeReviews = { failed: true, message: error instanceof Error ? error.message : String(error) };
            console.warn('End-of-day intake review failed:', error);
        }
        const result = await processDueFollowUpAutomationSteps({
            supabase: getSupabaseAdmin(),
            limit: 10
        });
        const chatbotFollowUps = await processDueChatbotFollowUps({
            supabase: getSupabaseAdmin(),
            limit: 20
        });

        return NextResponse.json({
            success: true,
            ...result,
            chatbotFollowUps,
            messagingAutoTag,
            intakeReviews,
            inboundRecovery,
            meta_ads: metaAds,
            duration: Date.now() - startTime
        });
    } catch (error) {
        console.error('Follow-up automation cron failed:', error);
        return NextResponse.json(
            {
                error: 'Follow-up automation cron failed',
                message: (error as Error).message,
                duration: Date.now() - startTime
            },
            { status: 500 }
        );
    }
}
