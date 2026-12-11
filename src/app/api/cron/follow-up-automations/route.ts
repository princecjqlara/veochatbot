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
export async function GET(_request: NextRequest) {
    const startTime = Date.now();
    let metaAds: Record<string,unknown> = {skipped:true};

    if (process.env.VEO_WORKSPACE_ENABLED === 'true') {
        // The Meta-ads piggyback stays authenticated: cron-jobs.org calls this
        // route without a secret, so scheduled ad refresh keeps its own check.
        const hasCronSecret = !!process.env.CRON_SECRET && _request.headers.get('authorization') === `Bearer ${process.env.CRON_SECRET}`;
        if (!hasCronSecret) {
            metaAds = { skipped: true, reason: 'cron_secret_required' };
        } else {
            waitUntil(runScheduledMetaAds().then(result => {
                console.info('[META_ADS_EXISTING_CRON]', {complete:result.complete,skipped:!!result.skipped,reason:result.reason||null,attempted:result.reports.filter(r=>!r.skipped).length});
            }).catch(()=>{console.warn('[META_ADS_EXISTING_CRON] Automatic refresh needs retry');}));
            metaAds={accepted:true,interval_minutes:60,trigger:'existing_follow_up_cron'};
        }
    }

    try {
        let inboundRecovery: Record<string, unknown>;
        try { inboundRecovery = await recoverMissingChatbotMessages(); }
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
        // Follow-ups are this route's primary job. Run them before the nested
        // campaign worker, which can consume almost the entire external cron
        // request timeout when campaign delivery is slow.
        const result = await processDueFollowUpAutomationSteps({
            supabase: getSupabaseAdmin(),
            limit: 10
        });
        const chatbotFollowUps = await processDueChatbotFollowUps({
            supabase: getSupabaseAdmin(),
            limit: 20
        });

        // Reuse the already-configured minute job on cron-jobs.org to advance
        // durable immediate campaigns. Atomic recipient claims make this safe
        // even when a separate campaign-scheduled job also exists.
        let campaignWorker: Record<string, unknown> = { skipped: true };
        try {
            const campaignUrl = new URL('/api/cron/campaign-scheduled', _request.url);
            const campaignResponse = await fetch(campaignUrl, {
                method: 'GET',
                cache: 'no-store',
                signal: AbortSignal.timeout(25_000)
            });
            const campaignBody = await campaignResponse.json().catch(() => ({}));
            campaignWorker = {
                ok: campaignResponse.ok,
                status: campaignResponse.status,
                ...campaignBody
            };
        } catch (campaignError) {
            campaignWorker = {
                ok: false,
                retryable: true,
                message: campaignError instanceof Error ? campaignError.message : String(campaignError)
            };
            console.warn('Campaign continuation from follow-up cron failed:', campaignError);
        }

        return NextResponse.json({
            success: true,
            ...result,
            chatbotFollowUps,
            campaignWorker,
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
