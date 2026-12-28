import { beginStudioReview, currentReview, studioTurn, type StudioTurn } from '@/lib/studio-review';
import { handleVideoReply, productionEnabled, productionPages } from '@/lib/video-project';
import { NextRequest, NextResponse } from 'next/server';
import { getChatbotSalesStopReason } from '@/lib/chatbot-sales-stop';
import { receiveWorkspaceEvents } from '@/lib/veo-events';
import { wakeWorkspaceEvents } from '@/lib/veo-event-wake';
import { veoEventReplay, peerEventClient, type ReplayFailureStage } from '@/lib/veo-event-context';
import { syncMessengerStageHistory } from '@/lib/messenger-stage-sync';
import { canAutomateReply } from '@/lib/human-agent-window';
import { messengerTimestamp } from '@/lib/messenger-timestamp';
import { getSupabaseAdmin } from '@/lib/supabase';
import { verifyWebhookSignature, sendMessage, sendMessengerGenericCarousel, getConversationForPsid, getUserProfile } from '@/lib/facebook';
import { isExpectedFacebookProfileLookupError } from '@/lib/facebook-errors';
import { getPhilippinesDayOfWeek, getPhilippinesHour } from '@/lib/philippines-time';
import { replaceTemplateVariables } from '@/lib/placeholders';
import { handleFollowUpWorkflowContactReply, stopWorkflowAutomationsFromPageMessage } from '@/lib/workflow-automations';
import { recordChatbotInterruptionIfNeeded, recordOutboundMessageEvent } from '@/lib/outbound-message-events';
import {
    generateChatbotResponse,
    extractChatbotContactDetails,
    getChatbotKnowledgePageId,
    type ChatbotConfig
} from '@/lib/chatbot';
import type { FacebookMessage } from '@/types';
import { getCommercialVideoMessageControls, resolveChatbotAction } from '@/lib/chatbot-interactions';
import {
    analyzeInboundCustomerImages,
    createChatbotMediaPublicViewUrl,
    createChatbotMediaSignedUrl,
    getInboundMessengerImageUrls,
    getReadyChatbotMediaForDocuments
} from '@/lib/chatbot-media';
import { getReadyChatbotDriveFilesForDocuments, getReadyChatbotDriveFolderForDocument } from '@/lib/chatbot-drive-folders';
import { cancelPendingChatbotFollowUps, scheduleChatbotFollowUps } from '@/lib/chatbot-follow-ups';
import { claimChatbotReply, finishChatbotReply } from '@/lib/chatbot-replies';
import { assertChatbotDeliveryAllowed, assertMessengerAutomationDeliveryAllowed, ChatbotDeliveryStoppedError } from '@/lib/chatbot-delivery';
import {
    classifyChatbotStopIntent,
    getChatbotContactState,
    getChatbotHandoffOptions,
    getChatbotStateStopReason,
    getMissingChatbotDetails,
    isChatbotContactAllowed,
    saveChatbotContactState,
    type ChatbotContactState,
    type ChatbotStopReason
} from '@/lib/chatbot-control';
import {
    isPipelineClosedForAutomation,
    isContactPipelineStage,
    chatbotStopReasonForPipelineStage,
    pipelineStageForMessengerSignal,
    pipelineStageForChatbotProgress,
    updateContactPipelineStage
} from '@/lib/contact-pipeline';
import { composeContactName, hasUsableContactName, normalizeContactName, pickPreferredContactName } from '../../../../lib/contact-names';
import { classifyMessengerSystemMessage, findLatestMessengerLeadStageEvent, findLatestMessengerSystemSignal, getMessengerHandoffMetadata, isMessengerAutomaticNotice, loadMessengerHistoryForStopCheck } from '@/lib/messaging-auto-tag';
import { evaluateCommercialVideoIntake, isCommercialVideoIntake, resolveCommercialVideoRequest } from '@/lib/chatbot-policy';
import { captureCommercialVideoFormProgress } from '@/lib/chatbot-form-progress';
import { usesSalesAssistant, salesSettings, normalizeSalesDetails, mergeSalesChatDetails, salesAssumptions, type SalesProgress } from '@/lib/chatbot-sales-assistant';
import { mergeSalesRecord, salesFormUrl } from '@/lib/chatbot-sales-store';
import { applyPricingOffer, assertPricingOfferActive, beginPricingDelivery, getContactPricingCatalog, getPricingQuoteContext, recordPricingDelivery, releasePricingOffer, renderPricingOffer, reservePricingOffer, type PricingOffer } from '@/lib/chatbot-pricing';
import { captureContactAdSource, captureStandaloneAdReferral } from '@/lib/ad-attribution';

export const maxDuration = 300;

const PROFILE_LOOKUP_FAILURE_TTL_MS = 60 * 60 * 1000;
const CONTACT_NAME_LOOKUP_TIMEOUT_MS = 2500;
const profileLookupSuppressedUntil = new Map<string, number>();

function isProfileLookupSuppressed(pageId: string, senderId: string) {
    const key = `${pageId}:${senderId}`;
    const suppressedUntil = profileLookupSuppressedUntil.get(key) || 0;
    if (suppressedUntil <= Date.now()) {
        profileLookupSuppressedUntil.delete(key);
        return false;
    }

    return true;
}

function suppressProfileLookup(pageId: string, senderId: string) {
    if (profileLookupSuppressedUntil.size >= 5000) {
        const now = Date.now();
        for (const [key, suppressedUntil] of profileLookupSuppressedUntil) {
            if (suppressedUntil <= now) profileLookupSuppressedUntil.delete(key);
        }
    }

    profileLookupSuppressedUntil.set(`${pageId}:${senderId}`, Date.now() + PROFILE_LOOKUP_FAILURE_TTL_MS);
}

// GET /api/facebook/webhook - Verify webhook
export async function GET(request: NextRequest) {
    const searchParams = request.nextUrl.searchParams;
    const mode = searchParams.get('hub.mode');
    const token = searchParams.get('hub.verify_token');
    const challenge = searchParams.get('hub.challenge');
    const showToken = searchParams.get('show_token') === 'true';

    const appSecret = process.env.FACEBOOK_APP_SECRET;
    const appId = process.env.FACEBOOK_CLIENT_ID;
    const verifyToken = process.env.FACEBOOK_WEBHOOK_VERIFY_TOKEN?.trim();

    if (!appSecret || !appId || !verifyToken) {
        return NextResponse.json({ error: 'Facebook app credentials or webhook verify token not configured' }, { status: 500 });
    }

    // Show token in development mode for Facebook webhook setup
    const isDevelopment = process.env.NODE_ENV !== 'production';
    if (showToken && isDevelopment) {
        console.log('🔵 Webhook verify token requested (development mode)');
        return NextResponse.json({
            verify_token: verifyToken,
            message: 'Use this token when setting up your Facebook webhook',
            webhook_url: `${process.env.NEXTAUTH_URL || 'http://localhost:3000'}/api/facebook/webhook`,
            app_id: appId,
            environment: 'development'
        });
    }

    if (mode === 'subscribe' && token === verifyToken) {
        console.log('✅ Webhook verified successfully');
        if (isDevelopment) {
            console.log('🔵 Webhook verification details:', {
                mode,
                challenge_length: challenge?.length,
                app_id: appId
            });
        }
        return new NextResponse(challenge, { status: 200 });
    }

    if (isDevelopment) {
        console.warn('⚠️ Webhook verification failed:', {
            mode,
            token_provided: !!token,
            token_match: token === verifyToken
        });
    }
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
}

// POST /api/facebook/webhook - Receive webhook events
export async function POST(request: NextRequest) {
    if (process.env.VEO_WORKSPACE_ENABLED === 'true' && !veoEventReplay.getStore()) {
        return receiveWorkspaceEvents(request, () => wakeWorkspaceEvents(POST, request.nextUrl.origin));
    }
    // Compatible deployments journal post-cutoff events before workspace mode is enabled.
    // The database rejects pre-launch events, closing the deployment-to-launch collection gap.
    if (process.env.VEO_WORKSPACE_ENABLED !== 'true' && process.env.VEO_JAUCIAN_SECRET) {
        const recorded = await receiveWorkspaceEvents(request.clone());
        if (!recorded.ok) return recorded;
    }
    const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const replay = veoEventReplay.getStore() === true;
    const logPrefix = `[FB_WEBHOOK][${requestId}]`;
    const logInfo = (message: string, data?: unknown) => {
        if (replay) return;
        if (data !== undefined) {
            console.log(`${logPrefix} ${message}`, data);
            return;
        }
        console.log(`${logPrefix} ${message}`);
    };
    const logWarn = (message: string, data?: unknown) => {
        if (data !== undefined) {
            console.warn(`${logPrefix} ${message}`, data);
            return;
        }
        console.warn(`${logPrefix} ${message}`);
    };
    const logError = (message: string, data?: unknown) => {
        if (data !== undefined) {
            console.error(`${logPrefix} ${message}`, data);
            return;
        }
        console.error(`${logPrefix} ${message}`);
    };

    try {
        const body = await request.text();
        const signature = request.headers.get('x-hub-signature-256') || '';
        const appSecret = process.env.FACEBOOK_APP_SECRET!;

        // Verify signature in production only (skip in development for easier testing)
        const isDevelopment = process.env.NODE_ENV !== 'production';
        if (!isDevelopment && appSecret) {
            if (!verifyWebhookSignature(body, signature, appSecret)) {
                logError('Webhook signature verification failed');
                return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
            }
        } else if (isDevelopment) {
            logInfo('Webhook signature verification skipped (development mode)');
        }

        const data = JSON.parse(body);
        const peer = peerEventClient.getStore();
        if (process.env.VEO_PEER_INBOX_ENABLED === 'true' && !peer) {
            return NextResponse.json({error:'Missing event owner'}, {status:503});
        }
        const supabase = peer ?? getSupabaseAdmin();
        let hadCriticalFailure = false;
        let failureStage = '';
        const fail = (stage: ReplayFailureStage) => {
            hadCriticalFailure = true;
            failureStage ||= stage;
        };

        let processedEntries = 0;
        let processedEvents = 0;
        let processedContacts = 0;
        let skippedEvents = 0;

        const entryCount = Array.isArray(data.entry) ? data.entry.length : 0;
        logInfo('Webhook payload parsed', {
            object: data.object,
            entryCount,
            bodyLength: body.length,
            signatureProvided: Boolean(signature)
        });

        // Process messaging events
        if (data.object === 'page') {
            for (const entry of data.entry) {
                processedEntries += 1;
                const pageId = entry.id;
                const messagingEvents = Array.isArray(entry.messaging) ? entry.messaging : [];
                const standbyEvents = Array.isArray((entry as { standby?: unknown[] }).standby)
                    ? (entry as { standby?: unknown[] }).standby || []
                    : [];

                const inboundEvents = [...messagingEvents, ...standbyEvents];

                if (standbyEvents.length > 0) {
                    logInfo('Received standby events for contact ingestion', {
                        pageId,
                        standbyCount: standbyEvents.length
                    });
                }

                if (inboundEvents.length === 0) {
                    logInfo('Skipping entry with no inbound events', { pageId });
                    continue;
                }

                // Get our page record
                const { data: page, error: pageError } = await supabase
                    .from('pages')
                    .select('id, name, access_token')
                    .eq('fb_page_id', pageId)
                    .single();

                if (pageError) {
                    logError('Failed to fetch page by fb_page_id', {
                        pageId,
                        error: pageError.message
                    });
                    fail('page');
                    continue;
                }

                if (!page) {
                    logWarn('No internal page record found for webhook entry', { pageId });
                    continue;
                }

                // Fetch welcome message config for this page (cached per webhook batch)
                let welcomeConfig: { enabled: boolean; message_text: string; buttons: Array<{ type: string; text: string; url?: string; payload?: string }> } | null = null;
                let welcomeConfigFetched = false;
                let cachedChatbotConfig: ChatbotConfig | null = null;
                let chatbotConfigFetched = false;
                const loadChatbotConfig = async (): Promise<ChatbotConfig | null> => {
                    if (chatbotConfigFetched) return cachedChatbotConfig;
                    try {
                        const { data: storedChatbotConfig, error: chatbotConfigError } = await supabase
                            .from('chatbot_configs')
                            .select('*')
                            .eq('page_id', page.id)
                            .maybeSingle();

                        if (chatbotConfigError) {
                            logWarn('Failed to fetch chatbot config', {
                                pageId,
                                pageDbId: page.id,
                                error: chatbotConfigError.message
                            });
                        } else {
                            cachedChatbotConfig = storedChatbotConfig as ChatbotConfig | null;
                        }
                    } catch (chatbotConfigError) {
                        logWarn('Chatbot config is unavailable; skipping automatic reply', {
                            pageId,
                            pageDbId: page.id,
                            error: (chatbotConfigError as Error).message
                        });
                    }
                    chatbotConfigFetched = true;
                    return cachedChatbotConfig;
                };

                // Process inbound events from both messaging and standby arrays
                if (inboundEvents.length > 0) {
                    const failedHandoffContacts = new Set<string>();
                    // A Meta batch can list the customer's message before a
                    // staff handoff. Apply outbound stops before generating replies.
                    inboundEvents.sort((left, right) =>
                        Number(right.sender?.id === pageId) - Number(left.sender?.id === pageId));
                    for (const event of inboundEvents) {
                        processedEvents += 1;
                        try {
                            const isStandbyEvent = standbyEvents.includes(event);
                            const eventType = event.message
                                ? 'message'
                                : event.postback
                                    ? 'postback'
                                    : event.referral
                                        ? 'referral'
                                        : event.delivery
                                            ? 'delivery'
                                            : event.read
                                                ? 'read'
                                                : event.optin
                                                    ? 'optin'
                                                    : 'unknown';
                            const senderId = event.sender?.id;
                            const recipientId = event.recipient?.id;

                            if (!senderId) {
                                skippedEvents += 1;
                                logWarn('Skipping messaging event without sender id', {
                                    pageId,
                                    recipientId: recipientId ?? null,
                                    eventType,
                                    eventKeys: Object.keys(event || {})
                                });
                                continue;
                            }

                            const isFromContact = senderId !== pageId;
                            if (isFromContact && failedHandoffContacts.has(senderId)) {
                                skippedEvents += 1;
                                continue;
                            }

                            // Page echoes can carry the manual workflow stop code.
                            if (!isFromContact) {
                                skippedEvents += 1;
                                const outboundMessageText = typeof event.message?.text === 'string'
                                    ? event.message.text.trim()
                                    : '';

                                if (eventType === 'message' && recipientId) {
                                    const stageSignal = classifyMessengerSystemMessage(outboundMessageText);
                                    // API echoes include app_id even before the send's
                                    // attribution has been saved. Do not stop on our own echo.
                                    let humanReply = event.message?.is_echo === true && !event.message.app_id &&
                                        !isMessengerAutomaticNotice(outboundMessageText);
                                    const echoMessageId = typeof event.message?.mid === 'string' ? event.message.mid.trim() : '';
                                    if (humanReply && echoMessageId) {
                                        const { data: attribution, error } = await supabase.from('outbound_message_events')
                                            .select('source_type').eq('page_id', page.id).eq('message_id', echoMessageId).maybeSingle();
                                        if (error) throw error;
                                        humanReply = !attribution || attribution.source_type === 'manual';
                                    }
                                    if (stageSignal || humanReply) {
                                        let { data: stageContact, error } = await supabase.from('contacts').select('id,pipeline_stage')
                                            .eq('page_id', page.id).eq('psid', recipientId).maybeSingle();
                                        if (error) throw error;
                                        if (!stageContact) {
                                            const inserted = await supabase.from('contacts')
                                                .upsert({ page_id: page.id, psid: recipientId },
                                                    { onConflict: 'page_id,psid', ignoreDuplicates: true })
                                                .select('id,pipeline_stage').maybeSingle();
                                            if (inserted.error) throw inserted.error;
                                            stageContact = inserted.data;
                                            if (!stageContact) {
                                                const found = await supabase.from('contacts').select('id,pipeline_stage')
                                                    .eq('page_id', page.id).eq('psid', recipientId).maybeSingle();
                                                if (found.error) throw found.error;
                                                stageContact = found.data;
                                            }
                                            if (!stageContact) throw new Error('Could not save Messenger handoff contact');
                                        }
                                        if (stageContact) {
                                            const state = await getChatbotContactState(supabase, page.id, stageContact.id);
                                            const staffAt = new Date(messengerTimestamp(event.timestamp) ?? Date.now()).toISOString();
                                            if (state?.messenger_history_reset_at && event.timestamp != null &&
                                                Date.parse(staffAt) < Date.parse(state.messenger_history_reset_at)) continue;
                                            // Delayed echoes from an acknowledged takeover must not stop a reviewed restart.
                                            if (!stageSignal && state?.automation_resumed_at &&
                                                Date.parse(staffAt) <= Date.parse(state.automation_resumed_at)) continue;
                                            const stopReason = stageSignal ||
                                                (state?.status === 'stopped' && state.stop_reason !== 'details_collected' ? state.stop_reason : null) || 'manual';
                                            await saveChatbotContactState(supabase, {
                                                pageId: page.id, contactId: stageContact.id, existingState: state, stopReason,
                                                pauseKind: state?.pause_kind === 'explicit_hold' || /^Lead stage set to /i.test(outboundMessageText)
                                                    ? 'explicit_hold' : 'human_takeover',
                                                humanActivityAt: staffAt
                                            });
                                            await cancelPendingChatbotFollowUps({ supabase, pageId: page.id,
                                                contactId: stageContact.id, reason: `Messenger handoff: ${stopReason}` });
                                            const stageSync = await syncMessengerStageHistory(supabase, { pageId: page.id,
                                                contactId: stageContact.id, facebookPageId: pageId,
                                                messages: [{ id: echoMessageId, message: outboundMessageText, from: { id: pageId }, created_time: staffAt }],
                                                options: getChatbotHandoffOptions(state) });
                                            if (!stageSync.events) await updateContactPipelineStage(supabase, { pageId: page.id,
                                                contactId: stageContact.id,
                                                stage: stageSignal && stageSignal !== 'manual'
                                                    ? pipelineStageForMessengerSignal(stageSignal)
                                                    : isContactPipelineStage(stageContact.pipeline_stage) ? stageContact.pipeline_stage : 'engaged',
                                                source: 'messenger' });
                                            try {
                                                await recordChatbotInterruptionIfNeeded(supabase, {
                                                    pageId: page.id, contactId: stageContact.id, messageId: echoMessageId,
                                                    source: 'business_suite', stateBeforeStop: state,
                                                    interruptionType: /^Lead stage set to /i.test(outboundMessageText)
                                                        ? 'lead_stage_change' : 'manual_message',
                                                    leadStage: stageSignal && stageSignal !== 'manual'
                                                        ? pipelineStageForMessengerSignal(stageSignal) : null
                                                });
                                            } catch (auditError) {
                                                logWarn('Messenger handoff saved but interruption audit failed', {
                                                    pageId, recipientId, error: (auditError as Error).message
                                                });
                                            }
                                        }
                                    }
                                }
                                if (eventType === 'message' && outboundMessageText && recipientId) {
                                    try {
                                        const stopResult = await stopWorkflowAutomationsFromPageMessage({
                                            supabase,
                                            pageId: page.id,
                                            contactPsid: recipientId,
                                            messageText: outboundMessageText
                                        });

                                        if (stopResult.stopped > 0) {
                                            logInfo('Stopped workflow automation from outbound page code', {
                                                pageId,
                                                recipientId,
                                                stopped: stopResult.stopped
                                            });
                                        }
                                    } catch (stopError) {
                                        logWarn('Failed to process outbound workflow stop code', {
                                            pageId,
                                            recipientId,
                                            error: (stopError as Error).message
                                        });
                                    }
                                }

                                // Preserve handoff/stop processing priority over analytics.
                                if (eventType === 'message' && recipientId) {
                                    const echoAt = messengerTimestamp(event.timestamp);
                                    if (echoAt != null) {
                                        try {
                                            const invalidated = await supabase.rpc('mark_conversion_source_dirty', {
                                                p_page_id: page.id, p_psid: recipientId, p_at: new Date(echoAt).toISOString()
                                            });
                                            if (invalidated?.error) logWarn('Payment projection source could not be marked for refresh', { pageId });
                                        } catch {
                                            logWarn('Payment projection source could not be marked for refresh', { pageId });
                                        }
                                    }
                                }

                                if (eventType === 'message' || eventType === 'postback' || eventType === 'referral') {
                                    logInfo('Skipping outbound page event from webhook payload', {
                                        pageId,
                                        senderId,
                                        recipientId: recipientId ?? null,
                                        eventType
                                    });
                                }
                                continue;
                            }

                        if (eventType === 'referral') {
                            try { await captureStandaloneAdReferral(supabase, page.id, pageId, event); }
                            catch { fail('referral'); logWarn('Ad referral touch could not be saved', { pageId }); }
                            continue;
                        }

                        let interactionTime = new Date();
                        const rawTimestamp = event.timestamp ?? (replay ? entry.time : undefined);
                        if (replay && messengerTimestamp(rawTimestamp) == null) {
                            // Keep invalid records available for investigation. Never renew their window.
                            fail('timestamp');
                            continue;
                        }
                        if (rawTimestamp !== undefined && rawTimestamp !== null) {
                            const normalized = messengerTimestamp(rawTimestamp);
                            const parsedTime = normalized == null ? null : new Date(normalized);

                            if (parsedTime) {
                                interactionTime = parsedTime;
                            } else {
                                logWarn('Invalid webhook event timestamp; using server time fallback', {
                                    pageId,
                                    senderId,
                                    eventType,
                                    rawTimestamp
                                });
                            }
                        } else {
                            logWarn('Webhook event missing timestamp; using server time fallback', {
                                pageId,
                                senderId,
                                eventType
                            });
                        }

                        const interactionAt = interactionTime.toISOString();

                        // Check if contact exists BEFORE upsert (to detect new contacts)
                        const { data: existingContact, error: existingContactError } = await supabase
                            .from('contacts')
                            .select('id, name, first_interaction_at, last_inbound_at, best_contact_hour, pipeline_stage, pipeline_stage_source, chatbot_enabled')
                            .eq('page_id', page.id)
                            .eq('psid', senderId)
                            .maybeSingle();

                        if (existingContactError) {
                            logError('Failed to check existing contact before upsert', {
                                pageId,
                                senderId,
                                error: existingContactError.message
                            });
                            fail('contact_read');
                            continue;
                        }

                        const superseded = Date.parse(existingContact?.last_inbound_at || '') > interactionTime.getTime();
                        if (replay && (superseded || !canAutomateReply(interactionAt))) {
                            // Ingest already advances contact clocks atomically for customer messages.
                            // A late postback can still need a contact. Never overwrite a concurrent insert.
                            let historical: { id: string } | null = existingContact;
                            if (!historical) {
                                const saved = await supabase.from('contacts').upsert({
                                    page_id: page.id, psid: senderId, first_interaction_at: interactionAt,
                                    last_interaction_at: interactionAt,
                                    ...(['message','postback'].includes(eventType) ? { last_inbound_at: interactionAt } : {})
                                }, { onConflict: 'page_id,psid', ignoreDuplicates: true }).select('id').maybeSingle();
                                if (saved.error || !saved.data) {
                                    fail('contact_save');
                                    continue;
                                }
                                historical = saved.data;
                            }
                            try {
                                await captureContactAdSource(supabase, { pageId: page.id, pageFacebookId: pageId,
                                    contactId: historical.id, event: { ...event, timestamp: rawTimestamp },
                                    priorFirstAt: existingContact?.first_interaction_at });
                            } catch { fail('ad_source'); }
                            if (eventType === 'message' || eventType === 'postback') {
                                try {
                                    const text = resolveChatbotAction(event.message?.quick_reply?.payload || event.postback?.payload)?.message
                                        || event.message?.text || event.postback?.title || event.postback?.payload;
                                    const stop = typeof text === 'string' && classifyChatbotStopIntent(text, {
                                        stopOnOptOut: true, stopOnRefusal: !superseded
                                    });
                                    if (stop) {
                                        if (process.env.VEO_PRODUCTION_PAGE_IDS?.trim()) {
                                            await handleVideoReply(supabase,page.id,historical.id,text,event.message?.mid || '',interactionAt,true);
                                        }
                                        const state = await getChatbotContactState(supabase, page.id, historical.id);
                                        if (state?.messenger_history_reset_at && Date.parse(state.messenger_history_reset_at) > interactionTime.getTime()) continue;
                                        if (state?.status !== 'stopped') {
                                            await saveChatbotContactState(supabase, {
                                                pageId: page.id, contactId: historical.id, existingState: state, stopReason: stop,
                                                inboundAt: superseded ? existingContact?.last_inbound_at : interactionAt
                                            });
                                        }
                                    }
                                    await cancelPendingChatbotFollowUps({ supabase, pageId: page.id, contactId: historical.id,
                                        reason: stop || 'Customer replied', beforeAnchorInboundAt: stop ? undefined : interactionAt });
                                } catch { fail('state'); }
                            }
                            continue;
                        }

                        const isNewContact = !existingContact;
                        const missingName = !hasUsableContactName(existingContact?.name);
                        const eventSenderName = normalizeContactName(event.sender?.name);
                        const shouldRefreshProfile =
                            (isNewContact || missingName) &&
                            !isProfileLookupSuppressed(page.id, senderId);

                        let profileName: string | null = null;
                        let conversationName: string | null = null;
                        let profilePic: string | null = null;
                        let resolvedConversation: Awaited<ReturnType<typeof getConversationForPsid>> = null;

                        if (shouldRefreshProfile) {
                            try {
                                const profile = await getUserProfile(senderId, page.access_token, {
                                    timeoutMs: CONTACT_NAME_LOOKUP_TIMEOUT_MS
                                });
                                profileName = normalizeContactName(profile.name);

                                profileName = pickPreferredContactName(
                                    profileName,
                                    composeContactName(profile.first_name, profile.last_name)
                                );

                                profilePic = typeof profile.profile_pic === 'string' ? profile.profile_pic.trim() || null : null;
                            } catch (profileError) {
                                const profileErrorMessage = (profileError as Error).message || String(profileError);
                                if (isExpectedFacebookProfileLookupError(profileErrorMessage)) {
                                    suppressProfileLookup(page.id, senderId);
                                } else {
                                    logWarn('Failed to fetch profile for contact enrichment', {
                                        pageId,
                                        senderId,
                                        isNewContact,
                                        missingName,
                                        error: profileErrorMessage
                                    });
                                }
                            }
                        }

                        if ((isNewContact || missingName) && !profileName && !eventSenderName) {
                            try {
                                resolvedConversation = await getConversationForPsid(
                                    pageId,
                                    senderId,
                                    page.access_token,
                                    { throwOnError: true, timeoutMs: CONTACT_NAME_LOOKUP_TIMEOUT_MS }
                                );
                                conversationName = pickPreferredContactName(
                                    ...(resolvedConversation?.participants?.data || [])
                                        .filter((participant) => participant.id === senderId)
                                        .map((participant) => participant.name),
                                    ...(resolvedConversation?.messages?.data || [])
                                        .filter((message) => message.from?.id === senderId)
                                        .map((message) => message.from?.name)
                                );
                            } catch (conversationError) {
                                logWarn('Failed to fetch conversation name for contact enrichment', {
                                    pageId,
                                    senderId,
                                    error: (conversationError as Error).message || String(conversationError)
                                });
                            }
                        }

                        const resolvedName = pickPreferredContactName(
                            profileName,
                            eventSenderName,
                            conversationName,
                            existingContact?.name
                        );
                        const existingNameShouldBeCleared =
                            typeof existingContact?.name === 'string' &&
                            !hasUsableContactName(existingContact.name);

                        const contactPayload: Record<string, unknown> = {
                            page_id: page.id,
                            psid: senderId,
                            ...(resolvedName ? { name: resolvedName } : existingNameShouldBeCleared ? { name: null } : {}),
                            ...(profilePic ? { profile_pic: profilePic } : {}),
                            last_interaction_at: interactionAt,
                            ...((eventType === 'message' || eventType === 'postback') && (
                                !existingContact?.last_inbound_at ||
                                new Date(existingContact.last_inbound_at).getTime() < interactionTime.getTime()
                            ) ? { last_inbound_at: interactionAt } : {}),
                            updated_at: new Date().toISOString(),
                            ...(isNewContact ? { first_interaction_at: interactionAt } : {})
                        };

                        let { data: contact, error: contactUpsertError } = await supabase
                            .from('contacts')
                            .upsert(contactPayload, {
                                onConflict: 'page_id,psid'
                            })
                            .select('id, name, best_contact_hour, pipeline_stage, pipeline_stage_source, chatbot_enabled')
                            .single();

                        if (
                            contactUpsertError &&
                            isNewContact &&
                            Object.prototype.hasOwnProperty.call(contactPayload, 'first_interaction_at') &&
                            /first_interaction_at/i.test(contactUpsertError.message || '')
                        ) {
                            const { first_interaction_at: _ignored, ...legacyContactPayload } = contactPayload;

                            logWarn('Retrying contact upsert without first_interaction_at due to schema mismatch', {
                                pageId,
                                senderId,
                                error: contactUpsertError.message
                            });
                            const retryResult = await supabase
                                .from('contacts')
                                .upsert(legacyContactPayload, {
                                    onConflict: 'page_id,psid'
                                })
                                .select('id, name, best_contact_hour, pipeline_stage, pipeline_stage_source, chatbot_enabled')
                                .single();

                            contact = retryResult.data;
                            contactUpsertError = retryResult.error;
                        }

                        if (contactUpsertError && isNewContact) {
                            const { first_interaction_at: _ignored, ...insertContactPayload } = contactPayload;

                            logWarn('Upsert failed for new contact, retrying with direct insert', {
                                pageId,
                                senderId,
                                error: contactUpsertError.message
                            });
                            const insertResult = await supabase
                                .from('contacts')
                                .insert(insertContactPayload)
                                .select('id, name, best_contact_hour, pipeline_stage, pipeline_stage_source, chatbot_enabled')
                                .single();

                            contact = insertResult.data;
                            contactUpsertError = insertResult.error;
                        }

                        if (contactUpsertError) {
                            logError('Failed to create or update contact from webhook', {
                                pageId,
                                senderId,
                                error: contactUpsertError.message
                            });
                            fail('contact_save');
                            continue;
                        }

                        processedContacts += 1;
                        if (contact) {
                            try {
                                await captureContactAdSource(supabase, { pageId: page.id, pageFacebookId: pageId,
                                    contactId: contact.id, event, priorFirstAt: existingContact?.first_interaction_at,
                                    knownConversation: resolvedConversation });
                            } catch {
                                // Ask Meta to retry the signed event; existing reply claims
                                // remain responsible for avoiding duplicate bot deliveries.
                                fail('ad_source');
                                logWarn('Ad-source evidence could not be saved', { pageId, eventType });
                            }
                        }
                        let welcomeMessageSent = false;
                        let conversationHistoryUnavailable = false;
                        const clickedChatbotAction = resolveChatbotAction(event.message?.quick_reply?.payload || event.postback?.payload);
                        const inboundMessageText = clickedChatbotAction?.message || (typeof event.message?.text === 'string'
                            ? event.message.text.trim()
                            : typeof event.postback?.title === 'string' && event.postback.title.trim()
                                ? event.postback.title.trim()
                                : typeof event.postback?.payload === 'string' ? event.postback.payload.trim() : '');
                        const inboundImageUrls = getInboundMessengerImageUrls(event.message);
                        // Order production has a separate lifecycle. Never reopen sales automation after purchase.
                        const productionReply = !!contact && eventType === 'message' && !isStandbyEvent && rawTimestamp != null &&
                            await handleVideoReply(supabase, page.id, contact.id, event.message?.text || '',
                                event.message?.mid || '', interactionAt, !!event.message?.attachments?.length);

                        const inboundChatbotConfig = (eventType === 'message' || eventType === 'postback') &&
                            (inboundMessageText || inboundImageUrls.length > 0) &&
                            !isStandbyEvent
                            ? await loadChatbotConfig()
                            : null;
                        const chatbotWillHandleInboundInquiry = Boolean(
                            contact &&
                            inboundChatbotConfig?.enabled &&
                            contact.chatbot_enabled !== false && isChatbotContactAllowed(inboundChatbotConfig, contact.id)
                        );

                        // A contact can be new to our database while already having an
                        // existing Messenger thread. Read that thread before treating
                        // the person as a brand-new conversation.
                        if (isNewContact && !resolvedConversation) {
                            try {
                                resolvedConversation = await getConversationForPsid(
                                    pageId,
                                    senderId,
                                    page.access_token,
                                    { throwOnError: true, timeoutMs: 5000 }
                                );
                            } catch (conversationError) {
                                conversationHistoryUnavailable = true;
                                logWarn('Could not verify conversation history for new contact; skipping welcome safely', {
                                    pageId,
                                    senderId,
                                    error: (conversationError as Error).message || String(conversationError)
                                });
                            }
                        }

                        const currentInboundMessageId = typeof event.message?.mid === 'string'
                            ? event.message.mid.trim()
                            : '';
                        const hasPriorConversation = (resolvedConversation?.messages?.data || []).some((message) =>
                            !currentInboundMessageId || message.id !== currentInboundMessageId
                        );

                        // Send welcome message to new contacts
                        if (
                            isNewContact &&
                            contact &&
                            !hasPriorConversation &&
                            !conversationHistoryUnavailable &&
                            !chatbotWillHandleInboundInquiry
                        ) {
                            // Lazy-load welcome config once per page per webhook batch
                            if (!welcomeConfigFetched) {
                                const { data: wc, error: welcomeConfigError } = await supabase
                                    .from('welcome_messages')
                                    .select('enabled, message_text, buttons')
                                    .eq('page_id', page.id)
                                    .maybeSingle();

                                if (welcomeConfigError) {
                                    logWarn('Failed to fetch welcome message config', {
                                        pageId,
                                        pageDbId: page.id,
                                        error: welcomeConfigError.message
                                    });
                                } else {
                                    welcomeConfig = wc;
                                }
                                welcomeConfigFetched = true;
                            }

                            if (welcomeConfig?.enabled && welcomeConfig.message_text?.trim()) {
                                // Personalize the message
                                const contactName = (contact as { id: string; name?: string }).name || '';

                                let welcomeText = replaceTemplateVariables(welcomeConfig.message_text, {
                                    id: (contact as { id: string }).id || '',
                                    psid: senderId,
                                    page_id: page.id,
                                    name: contactName,
                                    last_interaction_at: null
                                });

                                const mappedWelcomeButtons = Array.isArray(welcomeConfig.buttons)
                                    ? welcomeConfig.buttons
                                        .map((button) => {
                                            const text = typeof button?.text === 'string' ? button.text.trim() : '';
                                            if (!text) return null;

                                            const buttonType = typeof button?.type === 'string' ? button.type.toUpperCase() : 'URL';
                                            if (buttonType === 'QUICK_REPLY') {
                                                const payload = typeof button?.payload === 'string' && button.payload.trim().length > 0
                                                    ? button.payload.trim()
                                                    : text;
                                                return {
                                                    type: 'POSTBACK' as const,
                                                    text,
                                                    payload
                                                };
                                            }

                                            const url = typeof button?.url === 'string' ? button.url.trim() : '';
                                            if (!url) return null;

                                            return {
                                                type: 'URL' as const,
                                                text,
                                                url
                                            };
                                        })
                                        .filter((button): button is { type: 'URL'; text: string; url: string } | { type: 'POSTBACK'; text: string; payload: string } => button !== null)
                                        .slice(0, 3)
                                    : [];

                                const welcomeMessagingType = 'RESPONSE';

                                // Send welcome message (must await in serverless environment)
                                try {
                                    await assertMessengerAutomationDeliveryAllowed({
                                        supabase, pageId: page.id, facebookPageId: pageId,
                                        accessToken: page.access_token, contactId: contact.id,
                                        psid: senderId, anchorInboundAt: interactionAt, enforceReplyWindow: replay
                                    });
                                    const sendResult = await sendMessage(
                                        pageId,
                                        page.access_token,
                                        senderId,
                                        welcomeText,
                                        welcomeMessagingType,
                                        undefined,
                                        undefined,
                                        undefined,
                                        mappedWelcomeButtons.length > 0 ? mappedWelcomeButtons : undefined
                                    );
                                    await recordOutboundMessageEvent(supabase, {
                                        pageId: page.id,
                                        contactId: (contact as { id: string }).id,
                                        messageId: sendResult.message_id,
                                        sourceType: 'welcome',
                                        sourceName: 'Welcome message',
                                        messageKind: welcomeMessagingType
                                    });
                                    welcomeMessageSent = true;
                                    logInfo('Welcome message sent to new contact', {
                                        pageId,
                                        senderId,
                                        messagingType: welcomeMessagingType,
                                        buttonCount: mappedWelcomeButtons.length
                                    });
                                } catch (err) {
                                    logError('Failed to send welcome message', {
                                        pageId,
                                        senderId,
                                        error: (err as Error).message
                                    });
                                }
                            }
                        }

                        // Record interaction for best time to contact analysis
                        if (contact) {
                            // Attachments are replies too. The workflow handler
                            // does not require text, so schedule/reset on every
                            // inbound message rather than text-only messages.
                            if (eventType === 'message' || eventType === 'postback') {
                                try {
                                    await cancelPendingChatbotFollowUps({
                                        supabase,
                                        pageId: page.id,
                                        contactId: contact.id,
                                        reason: 'Customer replied',
                                        // Duplicate or out-of-order webhooks must
                                        // preserve the current/newer sequence.
                                        beforeAnchorInboundAt: interactionAt,
                                        now: interactionTime
                                    });
                                } catch (followUpCancelError) {
                                    logWarn('Could not cancel pending chatbot follow-ups', {
                                        pageId,
                                        senderId,
                                        contactId: contact.id,
                                        error: (followUpCancelError as Error).message
                                    });
                                }

                                try {
                                    const pipelineClosed = isPipelineClosedForAutomation(
                                        (contact as { pipeline_stage?: unknown }).pipeline_stage,
                                        (contact as { pipeline_stage_source?: unknown }).pipeline_stage_source
                                    );
                                    const workflowResult = pipelineClosed || productionReply
                                        ? { scheduled: 0, continued: 0, reset: 0, stopped: 0, errors: 0 }
                                        : await handleFollowUpWorkflowContactReply({
                                        supabase,
                                        page: {
                                            id: page.id,
                                            fb_page_id: pageId,
                                            access_token: page.access_token
                                        },
                                        contact: {
                                            id: contact.id,
                                            psid: senderId,
                                            page_id: page.id,
                                            name: (contact as { name?: string | null }).name || null,
                                            last_interaction_at: interactionAt
                                        },
                                        messageText: inboundMessageText,
                                        interactionAt
                                        });

                                    if (
                                        workflowResult.scheduled > 0 ||
                                        workflowResult.continued > 0 ||
                                        workflowResult.reset > 0 ||
                                        workflowResult.stopped > 0 ||
                                        workflowResult.errors > 0
                                    ) {
                                        logInfo('Processed follow-up workflow automations', {
                                            pageId,
                                            senderId,
                                            contactId: contact.id,
                                            ...workflowResult
                                        });
                                    }
                                } catch (workflowError) {
                                    logWarn('Failed to process follow-up workflow automations', {
                                        pageId,
                                        senderId,
                                        contactId: contact.id,
                                        error: (workflowError as Error).message
                                    });
                                }
                            }

                            const inboundMessageId = typeof event.message?.mid === 'string'
                                ? event.message.mid.trim()
                                : typeof event.postback?.mid === 'string' ? event.postback.mid.trim()
                                    : eventType === 'postback' && rawTimestamp != null
                                        ? `postback:${pageId}:${senderId}:${messengerTimestamp(rawTimestamp) ?? rawTimestamp}:${event.postback?.payload || event.postback?.title || ''}`
                                        : '';

                            if (
                                (eventType === 'message' || eventType === 'postback') &&
                                (inboundMessageText || inboundImageUrls.length > 0) &&
                                inboundMessageId &&
                                !isStandbyEvent &&
                                !welcomeMessageSent && !productionReply
                            ) {
                                const chatbotConfig = await loadChatbotConfig();

                                if (chatbotConfig?.enabled && contact.chatbot_enabled !== false && isChatbotContactAllowed(chatbotConfig, contact.id)) {
                                    let chatbotState: ChatbotContactState | null = null;
                                    let chatbotConversationHistory: FacebookMessage[] = [];
                                    let liveStageStopReason: ChatbotStopReason | null = null;
                                    let conversationAuditFailed = false;
                                    try {
                                        chatbotState = await getChatbotContactState(supabase, page.id, contact.id);
                                        if (!resolvedConversation) {
                                            resolvedConversation = await getConversationForPsid(
                                                pageId,
                                                senderId,
                                                page.access_token,
                                                { throwOnError: true, timeoutMs: 5000 }
                                            );
                                        }
                                        const conversationMessages = await loadMessengerHistoryForStopCheck({
                                            facebookPageId: pageId, accessToken: page.access_token,
                                            initialPage: resolvedConversation?.messages, requireAvailable: true,
                                            ...getChatbotHandoffOptions(chatbotState, interactionAt)
                                        });
                                        chatbotConversationHistory = conversationMessages.filter((message): message is FacebookMessage =>
                                            typeof message.id === 'string' && typeof message.message === 'string' &&
                                            typeof message.from?.id === 'string' && typeof message.created_time === 'string'
                                        );
                                        const liveLeadStageEvent = findLatestMessengerLeadStageEvent(
                                            conversationMessages,
                                            pageId,
                                            getChatbotHandoffOptions(chatbotState, interactionAt)
                                        );
                                        liveStageStopReason = findLatestMessengerSystemSignal(
                                            conversationMessages,
                                            pageId,
                                            getChatbotHandoffOptions(chatbotState, interactionAt)
                                        );
                                        if (liveLeadStageEvent) {
                                            try {
                                                await recordChatbotInterruptionIfNeeded(supabase, {
                                                    pageId: page.id,
                                                    contactId: contact.id,
                                                    messageId: liveLeadStageEvent.messageId,
                                                    source: 'business_suite',
                                                    interruptionType: 'lead_stage_change',
                                                    leadStage: liveLeadStageEvent.signal === 'manual' ? null : pipelineStageForChatbotProgress({
                                                        stopReason: liveLeadStageEvent.signal
                                                    }),
                                                    interruptedAt: liveLeadStageEvent.createdTime || undefined
                                                });
                                            } catch (interruptionError) {
                                                logWarn('Could not record lead-stage bot interruption', {
                                                    pageId,
                                                    senderId,
                                                    contactId: contact.id,
                                                    error: (interruptionError as Error).message
                                                });
                                            }
                                        }
                                        if (liveStageStopReason) {
                                            await saveChatbotContactState(supabase, {
                                                pageId: page.id, contactId: contact.id,
                                                existingState: await getChatbotContactState(supabase, page.id, contact.id),
                                                stopReason: liveStageStopReason,
                                                ...getMessengerHandoffMetadata(conversationMessages, pageId,
                                                    getChatbotHandoffOptions(chatbotState, interactionAt))
                                            });
                                            await cancelPendingChatbotFollowUps({ supabase, pageId: page.id,
                                                contactId: contact.id, reason: `Messenger lead stage: ${liveStageStopReason}` });
                                            const stageSync = await syncMessengerStageHistory(supabase, { pageId: page.id, contactId: contact.id,
                                                facebookPageId: pageId, messages: conversationMessages,
                                                options: getChatbotHandoffOptions(chatbotState, interactionAt) });
                                            if (!stageSync.events) await updateContactPipelineStage(supabase, {
                                                pageId: page.id,
                                                contactId: contact.id,
                                                stage: pipelineStageForMessengerSignal(liveStageStopReason),
                                                source: 'messenger',
                                                now: interactionTime
                                            });
                                        }
                                    } catch (conversationError) {
                                        conversationAuditFailed = true;
                                        fail('history');
                                        logWarn('Could not verify live Lead Center stage; skipping automatic reply safely', {
                                            pageId,
                                            senderId,
                                            contactId: contact.id,
                                            error: (conversationError as Error).message || String(conversationError)
                                        });
                                    }

                                    let stateStopReason: ChatbotStopReason | null = conversationAuditFailed
                                        ? 'manual'
                                        : chatbotStopReasonForPipelineStage(
                                            (contact as { pipeline_stage?: unknown }).pipeline_stage,
                                            (contact as { pipeline_stage_source?: unknown }).pipeline_stage_source,
                                            chatbotConfig
                                        ) || liveStageStopReason;
                                    try {
                                        chatbotState = await getChatbotContactState(supabase, page.id, contact.id);
                                        const storedStopReason = getChatbotStateStopReason(chatbotState, interactionTime);
                                        if (!stateStopReason) stateStopReason = await getChatbotSalesStopReason(supabase, page.id, contact.id);
                                        if (storedStopReason === 'window_expired') {
                                            // A fresh customer message opens a new seven-day activity window.
                                            // Other stop reasons remain durable until manually reset.
                                            chatbotState = null;
                                        } else if (!stateStopReason) {
                                            stateStopReason = storedStopReason;
                                        }
                                        stateStopReason = classifyChatbotStopIntent(inboundMessageText, {
                                                stopOnOptOut: chatbotConfig.stop_on_opt_out,
                                                stopOnRefusal: chatbotConfig.stop_on_refusal
                                            }) || stateStopReason;

                                        if (
                                            stateStopReason &&
                                            stateStopReason !== 'manual' &&
                                            (chatbotState?.status !== 'stopped' || chatbotState.stop_reason !== stateStopReason)
                                        ) {
                                            await saveChatbotContactState(supabase, {
                                                pageId: page.id,
                                                contactId: contact.id,
                                                existingState: chatbotState,
                                                collectedDetails: chatbotState?.collected_details || {},
                                                missingDetails: getMissingChatbotDetails(
                                                    chatbotConfig.details_to_collect,
                                                    chatbotState?.collected_details || {}
                                                ),
                                                inboundAt: interactionAt,
                                                stopReason: stateStopReason,
                                                now: interactionTime
                                            });
                                        }
                                    } catch (stateError) {
                                        stateStopReason = 'manual';
                                        fail('state');
                                        logWarn('Chatbot state is unavailable; skipping automatic reply safely', {
                                            pageId,
                                            senderId,
                                            error: (stateError as Error).message
                                        });
                                    }

                                    if (stateStopReason !== 'manual' && stateStopReason !== 'window_expired') {
                                        try {
                                            await updateContactPipelineStage(supabase, {
                                                pageId: page.id,
                                                contactId: contact.id,
                                                stage: pipelineStageForChatbotProgress({
                                                    stopReason: stateStopReason,
                                                    collectedDetails: chatbotState?.collected_details || {}
                                                }),
                                                source: 'chatbot',
                                                now: interactionTime
                                            });
                                        } catch (pipelineError) {
                                            logWarn('Could not update chatbot contact pipeline stage', {
                                                pageId,
                                                senderId,
                                                contactId: contact.id,
                                                error: (pipelineError as Error).message
                                            });
                                        }
                                    }

                                    if (usesSalesAssistant(chatbotConfig) && inboundMessageText && !currentReview(chatbotState)) {
                                        const settings = salesSettings(chatbotConfig.sales_assistant_settings);
                                        const base = chatbotState?.collected_details || {};
                                        const details = mergeSalesChatDetails(base, {}, [inboundMessageText], inboundMessageText, settings, chatbotState?.sales_progress?.last_question);
                                        const synced = await mergeSalesRecord(supabase, { pageId: page.id, contactId: contact.id,
                                            base, details, source: 'chat', eventKey: 'capture:' + inboundMessageId, observedAt: interactionAt,
                                            progress: { assumptions: salesAssumptions(details, settings),
                                                ...(!chatbotState?.last_bot_reply_at && !Object.keys(base).length && !chatbotConversationHistory.some(message => message.from?.id === pageId)
                                                    ? { introduction_pending: true } : {}) } });
                                        chatbotState = synced.state;
                                    }
                                    if (stateStopReason) {
                                        if (
                                            inboundMessageText && !conversationAuditFailed &&
                                            (isCommercialVideoIntake(chatbotConfig) || ['details_collected', 'qualified', 'converted', 'order_created'].includes(stateStopReason)) &&
                                            chatbotConfig.details_to_collect.length > 0
                                        ) {
                                            try {
                                                const details = await extractChatbotContactDetails({
                                                    salesProgress: chatbotState?.sales_progress,
                                                    config: chatbotConfig, pageId, pageName: page.name,
                                                    contactName: contact.name, inboundMessage: inboundMessageText,
                                                    history: chatbotConversationHistory,
                                                    collectedDetails: chatbotState?.collected_details || {},
                                                    hasClearRequest: chatbotState?.has_clear_request,
                                                    requestType: chatbotState?.request_type,
                                                    requestEvidence: chatbotState?.request_evidence
                                                });
                                                // Refresh the state before merging late answers so a
                                                // concurrent human handoff remains stopped.
                                                const latestState = usesSalesAssistant(chatbotConfig) ? (await mergeSalesRecord(supabase, {
                                                    pageId: page.id, contactId: contact.id, base: chatbotState?.collected_details || {}, details: details.collected_details,
                                                    source: 'chat', eventKey: 'extract:' + inboundMessageId, observedAt: interactionAt })).state : await getChatbotContactState(supabase, page.id, contact.id);
                                                await saveChatbotContactState(supabase, {
                                                    pageId: page.id, contactId: contact.id,
                                                    existingState: latestState || chatbotState,
                                                    collectedDetails: usesSalesAssistant(chatbotConfig) ? latestState?.collected_details : details.collected_details,
                                                    missingDetails: details.missing_details,
                                                    inboundAt: interactionAt,
                                                    stopReason: latestState?.stop_reason || stateStopReason,
                                                    hasClearRequest: details.has_clear_request,
                                                    requestType: details.request_type,
                                                    requestEvidence: details.request_evidence
                                                });
                                            } catch (detailError) {
                                                logWarn('Stopped bot could not update customer details', {
                                                    pageId, contactId: contact.id, error: (detailError as Error).message
                                                });
                                            }
                                        }
                                        logInfo('Chatbot reply skipped by stop rule', {
                                            pageId,
                                            senderId,
                                            contactId: contact.id,
                                            reason: stateStopReason
                                        });
                                    }

                                    let claimed = false;
                                    if (!stateStopReason) {
                                        try {
                                            claimed = await claimChatbotReply(supabase, {
                                                inboundMessageId,
                                                pageId: page.id,
                                                contactId: contact.id,
                                                inboundAt: interactionAt
                                            });
                                        } catch (claimError) {
                                            fail('reply_claim');
                                            logWarn('Could not claim chatbot reply', {
                                                pageId,
                                                senderId,
                                                inboundMessageId,
                                                error: (claimError as Error).message
                                            });
                                        }
                                    }

                                    if (claimed) {
                                        let lastOutboundMessageId: string | undefined;
                                        let pricingOffer: PricingOffer | null = null;
                                        let pricingMessage: string | null = null;
                                        let pricingSendStarted = false;
                                        try {
                                            if (isCommercialVideoIntake(chatbotConfig) && !usesSalesAssistant(chatbotConfig) && !currentReview(chatbotState)) {
                                                chatbotState = await captureCommercialVideoFormProgress(supabase, {
                                                    pageId: page.id, contactId: contact.id, existingState: chatbotState,
                                                    guidedSales: chatbotConfig.guided_sales_enabled, salesFormFields: chatbotConfig.sales_form_fields,
                                                    customerText: inboundMessageText, inboundAt: interactionAt
                                                });
                                            }
                                            const replyAutomationEpoch = chatbotState?.automation_epoch || 0;
                                            let replyMessages: string[] = [];
                                            let collectedDetails = chatbotState?.collected_details || {};
                                            let missingDetails = getMissingChatbotDetails(
                                                chatbotConfig.details_to_collect,
                                                collectedDetails
                                            );
                                            let generatedStopReason: ChatbotStopReason | null = null;
                                            let detailsComplete = false;
                                            let hasClearRequest = chatbotState?.has_clear_request || false;
                                            let requestType = chatbotState?.request_type;
                                            let requestEvidence = chatbotState?.request_evidence;
                                            let generatedMediaDocumentIds: string[] = [];
                                            let generatedDriveFileDocumentIds: string[] = [];
                                            let generatedLinkDocumentId: string | undefined;
                                            let salesProgress: SalesProgress | undefined;
                                            const previousReview = currentReview(chatbotState);
                                            const enabled = await productionEnabled(supabase,page.id);
                                            let studio: StudioTurn | undefined;
                                            // A completed customer form can go straight to the configured
                                            // provider, even if the conversational model is unavailable.
                                            if (!previousReview && enabled && productionPages().includes(page.id)) {
                                                const intent = resolveCommercialVideoRequest({history:chatbotConversationHistory,
                                                    pageId,inboundMessage:inboundMessageText,hasClearRequest,requestType,requestEvidence});
                                                studio = beginStudioReview(page.id,chatbotConfig,collectedDetails,intent.has_clear_request,
                                                    replyAutomationEpoch,interactionAt);
                                                if (studio) {
                                                    hasClearRequest = true;
                                                    requestType = intent.request_type;
                                                    requestEvidence = intent.request_evidence;
                                                }
                                            }
                                            try {
                                                if (previousReview && !enabled) {
                                                    studio = {review:previousReview,reply:''};
                                                } else if (previousReview) {
                                                    studio = studioTurn(previousReview, event.message?.text || '', inboundMessageId, interactionAt,
                                                        !!event.message?.attachments?.length || eventType !== 'message' || rawTimestamp == null);
                                                } else if (!studio) {
                                                    let chatbotInboundMessage = inboundMessageText;
                                                    if (inboundImageUrls.length > 0) {
                                                        try {
                                                            const visualSummary = await analyzeInboundCustomerImages({
                                                                imageUrls: inboundImageUrls,
                                                                caption: inboundMessageText
                                                            });
                                                            chatbotInboundMessage = [
                                                                inboundMessageText
                                                                    ? `Customer message: ${inboundMessageText}`
                                                                    : 'The customer sent one or more photos without a text caption.',
                                                                `Visual analysis of the customer photos: ${visualSummary}`
                                                            ].join('\n\n');
                                                        } catch (photoAnalysisError) {
                                                            logWarn('Could not analyze inbound customer photos; replying with safe image context', {
                                                                pageId,
                                                                senderId,
                                                                imageCount: inboundImageUrls.length,
                                                                error: (photoAnalysisError as Error).message
                                                            });
                                                            chatbotInboundMessage = [
                                                                inboundMessageText ? `Customer message: ${inboundMessageText}` : '',
                                                                'The customer sent one or more photos, but the visual content could not be read reliably. Do not claim to have seen their contents. Acknowledge the photos and ask one concise clarifying question.'
                                                            ].filter(Boolean).join('\n\n');
                                                        }
                                                    }
                                                    const generated = await generateChatbotResponse({
                                                        salesProgress: chatbotState?.sales_progress, formUrl: salesFormUrl(page.id, contact.id),
                                                        pricingCatalog: await getContactPricingCatalog(supabase, page.id, contact.id),
                                                        config: chatbotConfig,
                                                        contactName: (contact as { name?: string | null }).name,
                                                        pageName: page.name,
                                                        pageId,
                                                        inboundMessage: chatbotInboundMessage,
                                                        history: chatbotConversationHistory,
                                                        collectedDetails,
                                                        detailTargetCount: chatbotState?.detail_collection_target,
                                                        hasClearRequest,
                                                        requestType,
                                                        requestEvidence
                                                    });
                                                    replyMessages = generated.messages;
                                                    salesProgress = generated.sales_progress;
                                                    collectedDetails = generated.collected_details;
                                                    missingDetails = generated.missing_details;
                                                    detailsComplete = generated.details_complete;
                                                    hasClearRequest = generated.has_clear_request ?? hasClearRequest;
                                                    if (generated.has_clear_request !== undefined) {
                                                        requestType = generated.request_type;
                                                        requestEvidence = generated.request_evidence;
                                                    }
                                                    generatedMediaDocumentIds = generated.media_document_ids?.length
                                                        ? generated.media_document_ids
                                                        : generated.media_document_id
                                                            ? [generated.media_document_id]
                                                            : [];
                                                    generatedDriveFileDocumentIds = generated.drive_file_document_ids || [];
                                                    generatedLinkDocumentId = generated.link_document_id;
                                                    if (
                                                        generated.detected_stop_reason === 'opt_out' &&
                                                        chatbotConfig.stop_on_opt_out
                                                    ) {
                                                        generatedStopReason = 'opt_out';
                                                    } else if (
                                                        generated.detected_stop_reason === 'refusal' &&
                                                        chatbotConfig.stop_on_refusal
                                                    ) {
                                                        generatedStopReason = 'refusal';
                                                    } else if (
                                                        isCommercialVideoIntake(chatbotConfig)
                                                            ? !evaluateCommercialVideoIntake(collectedDetails, hasClearRequest).needsContinuation
                                                            : generated.details_complete && chatbotConfig.stop_when_details_collected
                                                    ) {
                                                        generatedStopReason = 'details_collected';
                                                    }
                                                    if (enabled && (!generatedStopReason || generatedStopReason === 'details_collected')) {
                                                        studio = beginStudioReview(page.id, chatbotConfig, collectedDetails, hasClearRequest,
                                                            replyAutomationEpoch, interactionAt);
                                                    }
                                                }
                                                if (studio) {
                                                    if (studio.answers) collectedDetails = {...collectedDetails,...studio.answers};
                                                    replyMessages = studio.reply ? [studio.reply] : [];
                                                    generatedStopReason = studio.review.phase === 'approved' ? 'details_collected' : null;
                                                    detailsComplete = !!generatedStopReason;
                                                    generatedMediaDocumentIds = [];
                                                    generatedDriveFileDocumentIds = [];
                                                    generatedLinkDocumentId = undefined;
                                                    salesProgress = undefined;
                                                }
                                            } catch (generationError) {
                                                logWarn('AI reply generation failed; retaining inquiry for retry', {
                                                    pageId,
                                                    senderId,
                                                    error: (generationError as Error).message
                                                });
                                                throw generationError;
                                            }

                                            if (generatedStopReason === 'opt_out' || generatedStopReason === 'refusal') {
                                                replyMessages = [];
                                            }

                                            if (!studio && replyMessages.length === 0 && !generatedStopReason) {
                                                throw new Error('Chatbot generated no reply; inquiry retained for retry');
                                            }

                                            const commercialPricing = isCommercialVideoIntake(chatbotConfig);
                                            const quote = getPricingQuoteContext({ config: chatbotConfig, pageId,
                                                history: chatbotConversationHistory, inboundMessage: inboundMessageText,
                                                collectedDetails, hasClearRequest });
                                            if (!studio && !generatedStopReason && quote.eligible &&
                                                (!commercialPricing || replyMessages.some(text => /PRICING PARA SA /i.test(text)))) {
                                                pricingOffer = await reservePricingOffer(supabase, { pageId: page.id, contactId: contact.id,
                                                    sourceKey: 'reply:' + inboundMessageId, followUp: false,
                                                    quoteEligible: true, durationSeconds: quote.durationSeconds });
                                                if (pricingOffer) {
                                                    const copyContext = { commercial: commercialPricing, contactName: contact.name,
                                                        business: collectedDetails['Business Name'] };
                                                    replyMessages = applyPricingOffer(replyMessages, pricingOffer, copyContext);
                                                    pricingMessage = renderPricingOffer(pricingOffer, copyContext);
                                                }
                                            }

                                            if (!previousReview && usesSalesAssistant(chatbotConfig)) {
                                                const synced = await mergeSalesRecord(supabase, { pageId: page.id, contactId: contact.id,
                                                    details: collectedDetails, base: chatbotState?.collected_details || {}, source: 'chat',
                                                    eventKey: 'extract:' + inboundMessageId, observedAt: interactionAt });
                                                const expected = normalizeSalesDetails(collectedDetails, salesSettings(chatbotConfig.sales_assistant_settings));
                                                const actual = normalizeSalesDetails(synced.state.collected_details, salesSettings(chatbotConfig.sales_assistant_settings));
                                                if (synced.conflicts.length || Object.keys({ ...expected, ...actual }).some(key => expected[key] !== actual[key])) {
                                                    throw new Error('Customer details changed during generation; retry with the latest form answers');
                                                }
                                                collectedDetails = synced.state.collected_details;
                                            }
                                            const [freshContactResult, freshState] = await Promise.all([
                                                supabase.from('contacts').select('pipeline_stage,pipeline_stage_source,chatbot_enabled')
                                                    .eq('page_id', page.id).eq('id', contact.id).maybeSingle(),
                                                getChatbotContactState(supabase, page.id, contact.id)
                                            ]);
                                            if (freshContactResult.error) throw freshContactResult.error;
                                            if (!freshContactResult.data) throw new Error('Contact unavailable before chatbot delivery');
                                            const freshPipelineStop = chatbotStopReasonForPipelineStage(
                                                freshContactResult.data.pipeline_stage, freshContactResult.data.pipeline_stage_source, chatbotConfig);
                                            const freshStateStop = getChatbotStateStopReason(freshState);
                                            if (freshContactResult.data.chatbot_enabled === false || (freshState?.automation_epoch || 0) !== replyAutomationEpoch || freshPipelineStop || (freshStateStop && freshStateStop !== 'window_expired')) {
                                                throw new ChatbotDeliveryStoppedError('Chatbot stopped during reply generation; automatic reply cancelled');
                                            }
                                            if (JSON.stringify(currentReview(freshState)) !== JSON.stringify(previousReview)) {
                                                throw new Error('Script version changed during reply');
                                            }
                                            chatbotState = freshState || chatbotState;
                                            // Retain answers even if Meta subsequently rejects delivery.
                                            await saveChatbotContactState(supabase, {
                                                pageId: page.id, contactId: contact.id, existingState: chatbotState,
                                                collectedDetails, missingDetails, inboundAt: interactionAt,
                                                studioReview: studio && studio.review.phase !== 'approved' && studio.review !== previousReview
                                                    ? studio.review : undefined,
                                                // Persist answers before delivery; apply this response's
                                                // completion stop only after its final message is sent.
                                                stopReason: generatedStopReason === 'details_collected' ? null : generatedStopReason,
                                                hasClearRequest: isCommercialVideoIntake(chatbotConfig) ? hasClearRequest : undefined,
                                                requestType: isCommercialVideoIntake(chatbotConfig) ? requestType : undefined,
                                                requestEvidence: isCommercialVideoIntake(chatbotConfig) ? requestEvidence : undefined
                                            });

                                            const checkDelivery = () => assertChatbotDeliveryAllowed({
                                                supabase, pageId: page.id, facebookPageId: pageId,
                                                accessToken: page.access_token, contactId: contact.id, psid: senderId,
                                                anchorInboundAt: interactionAt, enforceReplyWindow: replay,
                                                automationEpoch: replyAutomationEpoch,
                                                policyRevision: chatbotConfig.policy_revision || 1
                                            });
                                            let sentMedia = false;
                                            const knowledgePageId = getChatbotKnowledgePageId(chatbotConfig);
                                            let selectedDriveFolder = null;
                                            let selectedDriveFiles = [] as Awaited<ReturnType<typeof getReadyChatbotDriveFilesForDocuments>>;
                                            if (generatedDriveFileDocumentIds.length > 0 && !generatedStopReason) {
                                                try {
                                                    selectedDriveFiles = await getReadyChatbotDriveFilesForDocuments({
                                                        pageId: knowledgePageId,
                                                        documentIds: generatedDriveFileDocumentIds
                                                    });
                                                } catch (driveFileError) {
                                                    logWarn('Chatbot reply generated but indexed Drive file lookup failed', {
                                                        pageId,
                                                        senderId,
                                                        documentIds: generatedDriveFileDocumentIds,
                                                        error: (driveFileError as Error).message
                                                    });
                                                }
                                            }
                                            if (generatedLinkDocumentId && selectedDriveFiles.length === 0 && !generatedStopReason) {
                                                try {
                                                    selectedDriveFolder = await getReadyChatbotDriveFolderForDocument({
                                                        pageId: knowledgePageId,
                                                        documentId: generatedLinkDocumentId
                                                    });
                                                } catch (folderError) {
                                                    logWarn('Chatbot reply generated but Drive folder lookup failed', {
                                                        pageId,
                                                        senderId,
                                                        documentId: generatedLinkDocumentId,
                                                        error: (folderError as Error).message
                                                    });
                                                }
                                            }
                                            const deferQuestion = isCommercialVideoIntake(chatbotConfig) &&
                                                (selectedDriveFiles.length > 0 || generatedMediaDocumentIds.length > 0) &&
                                                replyMessages.length > 1 && /\?\s*$/.test(replyMessages[replyMessages.length - 1]);
                                            const sendReplyPart = async (messageIndex: number) => {
                                                const replyText = replyMessages[messageIndex];
                                                const controls = !studio && isCommercialVideoIntake(chatbotConfig)
                                                    ? getCommercialVideoMessageControls(replyMessages).find(item => item.message_index === messageIndex) : undefined;
                                                await checkDelivery();
                                                if (pricingOffer && replyText === pricingMessage) {
                                                    await assertPricingOfferActive(supabase, pricingOffer);
                                                }
                                                const isFinalMessage = messageIndex === replyMessages.length - 1;
                                                const buttons = [
                                                    ...(controls?.buttons || []).map(button => ({ type: 'POSTBACK' as const, text: button.title, payload: button.payload })),
                                                    ...(isFinalMessage && selectedDriveFolder ? [{ type: 'URL' as const, text: selectedDriveFolder.button_text, url: selectedDriveFolder.folder_url }] : [])
                                                ];
                                                const sendArgs: Parameters<typeof sendMessage> = [
                                                    pageId,
                                                    page.access_token,
                                                    senderId,
                                                    replyText.trim(),
                                                    'RESPONSE',
                                                    undefined,
                                                    undefined,
                                                    undefined,
                                                    buttons.length ? buttons : undefined
                                                ];
                                                if (controls?.quick_replies?.length) sendArgs[10] = controls.quick_replies;
                                                if (pricingOffer && replyText === pricingMessage) {
                                                    await beginPricingDelivery(supabase, pricingOffer);
                                                    pricingSendStarted = true;
                                                }
                                                const sendResult = await sendMessage(...sendArgs);
                                                lastOutboundMessageId = sendResult.message_id;

                                                if (pricingOffer && replyText === pricingMessage) {
                                                    await recordPricingDelivery(supabase, pricingOffer, sendResult.message_id);
                                                }

                                                await recordOutboundMessageEvent(supabase, {
                                                    pageId: page.id,
                                                    contactId: contact.id,
                                                    messageId: sendResult.message_id,
                                                    sourceType: 'chatbot',
                                                    sourceName: replyMessages.length > 1
                                                        ? `AI Chatbot (${messageIndex + 1}/${replyMessages.length})`
                                                        : 'AI Chatbot',
                                                    messageKind: 'RESPONSE'
                                                });
                                            };
                                            const initialPartCount = replyMessages.length - (deferQuestion ? 1 : 0);
                                            for (let messageIndex = 0; messageIndex < initialPartCount; messageIndex++) {
                                                await sendReplyPart(messageIndex);
                                            }

                                            if (selectedDriveFiles.length > 0 && !generatedStopReason) {
                                                try {
                                                    await checkDelivery();
                                                    const mediaResult = await sendMessengerGenericCarousel(
                                                        pageId,
                                                        page.access_token,
                                                        senderId,
                                                        selectedDriveFiles.map((file) => ({
                                                            title: file.name,
                                                            subtitle: file.media_type === 'image' ? 'Image sample' : 'Video sample',
                                                            url: file.web_view_url,
                                                            imageUrl: file.thumbnail_url || undefined,
                                                            buttonTitle: file.media_type === 'image' ? 'View image' : 'Watch video'
                                                        })),
                                                        'RESPONSE'
                                                    );
                                                    lastOutboundMessageId = mediaResult.message_id;
                                                    sentMedia = true;
                                                    await recordOutboundMessageEvent(supabase, {
                                                        pageId: page.id,
                                                        contactId: contact.id,
                                                        messageId: mediaResult.message_id,
                                                        sourceType: 'chatbot',
                                                        sourceName: selectedDriveFiles.length > 1
                                                            ? `AI Chatbot Drive carousel (${selectedDriveFiles.length} cards)`
                                                            : `AI Chatbot Drive card: ${selectedDriveFiles[0].name}`,
                                                        messageKind: selectedDriveFiles.length > 1
                                                            ? `Drive media carousel (${selectedDriveFiles.length} cards)`
                                                            : 'Drive media card'
                                                    });
                                                } catch (driveCarouselError) {
                                                    if (driveCarouselError instanceof ChatbotDeliveryStoppedError) throw driveCarouselError;
                                                    logWarn('Chatbot text sent but Drive file carousel failed', {
                                                        pageId,
                                                        senderId,
                                                        fileIds: selectedDriveFiles.map((file) => file.drive_file_id),
                                                        error: (driveCarouselError as Error).message
                                                    });
                                                }
                                            }

                                            if (generatedMediaDocumentIds.length > 0 && !generatedStopReason) {
                                                try {
                                                    const mediaItems = await getReadyChatbotMediaForDocuments({
                                                        pageId: knowledgePageId,
                                                        documentIds: generatedMediaDocumentIds
                                                    });
                                                    if (mediaItems.length > 0) {
                                                        const cards = await Promise.all(mediaItems.map(async (media) => {
                                                            const mediaUrl = await createChatbotMediaSignedUrl(media);
                                                            return {
                                                                title: media.title,
                                                                subtitle: media.usage_notes || `${media.media_type === 'image' ? 'Image' : 'Video'} sample`,
                                                                url: createChatbotMediaPublicViewUrl(media.id),
                                                                imageUrl: media.media_type === 'image' ? mediaUrl : undefined,
                                                                buttonTitle: media.media_type === 'image' ? 'View image' : 'Watch video'
                                                            };
                                                        }));
                                                        await checkDelivery();
                                                        const mediaResult = await sendMessengerGenericCarousel(
                                                            pageId,
                                                            page.access_token,
                                                            senderId,
                                                            cards,
                                                            'RESPONSE'
                                                        );
                                                        lastOutboundMessageId = mediaResult.message_id;
                                                        sentMedia = true;
                                                        await recordOutboundMessageEvent(supabase, {
                                                            pageId: page.id,
                                                            contactId: contact.id,
                                                            messageId: mediaResult.message_id,
                                                            sourceType: 'chatbot',
                                                            sourceName: mediaItems.length > 1
                                                                ? `AI Chatbot media carousel (${mediaItems.length} cards)`
                                                                : `AI Chatbot media card: ${mediaItems[0].title}`,
                                                            messageKind: mediaItems.length > 1
                                                                ? `media carousel (${mediaItems.length} cards)`
                                                                : 'media card'
                                                        });
                                                    }
                                                } catch (mediaError) {
                                                    if (mediaError instanceof ChatbotDeliveryStoppedError) throw mediaError;
                                                    logWarn('Chatbot text sent but media attachment failed', {
                                                        pageId,
                                                        senderId,
                                                        documentIds: generatedMediaDocumentIds,
                                                        error: (mediaError as Error).message
                                                    });
                                                }
                                            }

                                            if (deferQuestion) await sendReplyPart(replyMessages.length - 1);

                                            if (salesProgress && usesSalesAssistant(chatbotConfig)) {
                                                await mergeSalesRecord(supabase, { pageId: page.id, contactId: contact.id,
                                                    source: 'delivery', eventKey: 'delivered:' + inboundMessageId, observedAt: interactionAt,
                                                    progress: { ...salesProgress, ...(sentMedia ? { samples_sent: [...generatedMediaDocumentIds, ...generatedDriveFileDocumentIds] } : {}) } });
                                            }
                                            const latestDeliveryState = await getChatbotContactState(supabase, page.id, contact.id);
                                            const approving = studio?.review.phase === 'approved';
                                            if (approving && JSON.stringify(currentReview(latestDeliveryState)) !== JSON.stringify(previousReview)) {
                                                throw new Error('Script changed before approval');
                                            }
                                            await saveChatbotContactState(supabase, {
                                                pageId: page.id,
                                                contactId: contact.id,
                                                existingState: latestDeliveryState || chatbotState,
                                                studioReview: approving && latestDeliveryState?.status === 'active' ? studio?.review : undefined,
                                                collectedDetails: usesSalesAssistant(chatbotConfig) ? latestDeliveryState?.collected_details || collectedDetails : collectedDetails,
                                                missingDetails,
                                                inboundAt: interactionAt,
                                                botRepliedAt: replyMessages.length > 0 || sentMedia ? new Date().toISOString() : undefined,
                                                stopReason: latestDeliveryState?.status === 'stopped'
                                                    ? latestDeliveryState.stop_reason || 'manual'
                                                    : generatedStopReason,
                                                pauseKind: generatedStopReason === 'details_collected' && isCommercialVideoIntake(chatbotConfig) && latestDeliveryState?.status !== 'stopped'
                                                    ? 'ready_for_team' : undefined,
                                                hasClearRequest: isCommercialVideoIntake(chatbotConfig) ? hasClearRequest : undefined,
                                                requestType: isCommercialVideoIntake(chatbotConfig) ? requestType : undefined,
                                                requestEvidence: isCommercialVideoIntake(chatbotConfig) ? requestEvidence : undefined
                                            });

                                            const chatbotPipelineStage = pipelineStageForChatbotProgress({
                                                stopReason: generatedStopReason,
                                                detailsComplete: isCommercialVideoIntake(chatbotConfig) ? detailsComplete && hasClearRequest : detailsComplete,
                                                collectedDetails
                                            });
                                            try {
                                                await updateContactPipelineStage(supabase, {
                                                    pageId: page.id,
                                                    contactId: contact.id,
                                                    stage: chatbotPipelineStage,
                                                    source: 'chatbot'
                                                });
                                            } catch (pipelineError) {
                                                logWarn('Chatbot state saved but pipeline stage update failed', {
                                                    pageId,
                                                    senderId,
                                                    contactId: contact.id,
                                                    error: (pipelineError as Error).message
                                                });
                                            }

                                            if (
                                                !studio && !generatedStopReason &&
                                                latestDeliveryState?.status !== 'stopped' &&
                                                !isPipelineClosedForAutomation(chatbotPipelineStage, 'chatbot', chatbotConfig) &&
                                                (replyMessages.length > 0 || sentMedia)
                                            ) {
                                                try {
                                                    const scheduledFollowUps = await scheduleChatbotFollowUps({
                                                        supabase,
                                                        pageId: page.id,
                                                        contact: {
                                                            id: contact.id,
                                                            page_id: page.id,
                                                            psid: senderId,
                                                            name: (contact as { name?: string | null }).name || null,
                                                            best_contact_hour: (contact as { best_contact_hour?: number | null }).best_contact_hour,
                                                            last_interaction_at: interactionAt,
                                                            first_interaction_at: existingContact?.first_interaction_at || (isNewContact ? interactionAt : null),
                                                            pipeline_stage: chatbotPipelineStage,
                                                            pipeline_stage_source: 'chatbot'
                                                        },
                                                        config: chatbotConfig,
                                                        anchorInboundAt: interactionAt,
                                                        now: new Date()
                                                    });
                                                    if (scheduledFollowUps > 0) {
                                                        logInfo('Scheduled chatbot follow-ups', {
                                                            pageId,
                                                            senderId,
                                                            contactId: contact.id,
                                                            count: scheduledFollowUps
                                                        });
                                                    }
                                                } catch (followUpScheduleError) {
                                                    logWarn('Chatbot reply sent but follow-up scheduling failed', {
                                                        pageId,
                                                        senderId,
                                                        contactId: contact.id,
                                                        error: (followUpScheduleError as Error).message
                                                    });
                                                }
                                            }

                                            await finishChatbotReply(supabase, inboundMessageId, {
                                                status: 'sent',
                                                outboundMessageId: lastOutboundMessageId
                                            }).catch((finishError) => {
                                                logWarn('Chatbot reply sent but status update failed', {
                                                    pageId,
                                                    inboundMessageId,
                                                    error: (finishError as Error).message
                                                });
                                            });

                                            logInfo('Chatbot reply sent', {
                                                pageId,
                                                senderId,
                                                inboundMessageId,
                                                model: chatbotConfig.model,
                                                messageParts: replyMessages.length,
                                                stopReason: generatedStopReason,
                                                missingDetails
                                            });
                                        } catch (chatbotError) {
                                            if (!lastOutboundMessageId && !(chatbotError instanceof ChatbotDeliveryStoppedError)) {
                                                fail(chatbotError instanceof Error && chatbotError.name === 'OpenRouterPaymentRequired'
                                                    ? 'reply_credits' : 'reply_send');
                                            }
                                            await finishChatbotReply(supabase, inboundMessageId, {
                                                status: 'failed',
                                                outboundMessageId: lastOutboundMessageId,
                                                error: (chatbotError as Error).message
                                            }).catch(() => undefined);

                                            logWarn('Failed to send chatbot reply', {
                                                pageId,
                                                senderId,
                                                inboundMessageId,
                                                error: (chatbotError as Error).message
                                            });
                                        } finally {
                                            if (!pricingSendStarted) await releasePricingOffer(supabase, pricingOffer);
                                        }
                                    }
                                }
                            }

                            const hourOfDay = getPhilippinesHour(interactionTime);
                            const dayOfWeek = getPhilippinesDayOfWeek(interactionTime);

                            const { error: insertInteractionError } = await supabase
                                .from('contact_interactions')
                                .insert({
                                    contact_id: contact.id,
                                    page_id: page.id,
                                    interaction_at: interactionAt,
                                    hour_of_day: hourOfDay,
                                    day_of_week: dayOfWeek,
                                    is_from_contact: true
                                });

                            if (insertInteractionError) {
                                logWarn('Failed to save contact interaction', {
                                    pageId,
                                    senderId,
                                    contactId: contact.id,
                                    error: insertInteractionError.message
                                });
                            }

                            // Automatically recalculate best time to contact
                            const { data: interactions, error: interactionsError } = await supabase
                                .from('contact_interactions')
                                .select('hour_of_day')
                                .eq('contact_id', contact.id)
                                .eq('is_from_contact', true);

                            if (interactionsError) {
                                logWarn('Failed to fetch interaction history for best-time calculation', {
                                    pageId,
                                    senderId,
                                    contactId: contact.id,
                                    error: interactionsError.message
                                });
                                continue;
                            }

                            const interactionCount = interactions?.length || 0;
                            const hourDistribution: Record<number, number> = {};

                            for (const interaction of interactions || []) {
                                const hour = interaction.hour_of_day;
                                hourDistribution[hour] = (hourDistribution[hour] || 0) + 1;
                            }

                            // Find most common hour
                            let bestHour: number | null = null;
                            let maxCount = 0;
                            for (const [hour, count] of Object.entries(hourDistribution)) {
                                if (count > maxCount) {
                                    maxCount = count;
                                    bestHour = parseInt(hour);
                                }
                            }

                            // Determine confidence level
                            let confidence: string;
                            if (interactionCount >= 5) {
                                confidence = 'high';
                            } else if (interactionCount >= 2) {
                                confidence = 'medium';
                            } else if (interactionCount === 1) {
                                confidence = 'inferred';
                                // For single interaction, use neighbor inference (simplified - use this hour)
                                bestHour = hourOfDay;
                            } else {
                                confidence = 'none';
                            }

                            // Update contact with best time data
                            const { error: bestTimeUpdateError } = await supabase
                                .from('contacts')
                                .update({
                                    best_contact_hour: bestHour,
                                    best_contact_confidence: confidence
                                })
                                .eq('id', contact.id);

                            if (bestTimeUpdateError) {
                                logWarn('Failed to update best-time fields for contact', {
                                    pageId,
                                    senderId,
                                    contactId: contact.id,
                                    error: bestTimeUpdateError.message
                                });
                            }
                        }
                        } catch (eventError) {
                            skippedEvents += 1;
                            fail('event');
                            if (event.sender?.id === pageId && event.recipient?.id && event.message) {
                                failedHandoffContacts.add(event.recipient.id);
                            }
                            logError('Unhandled exception while processing inbound webhook event', {
                                pageId,
                                senderId: event?.sender?.id ?? null,
                                recipientId: event?.recipient?.id ?? null,
                                eventKeys: Object.keys(event || {}),
                                error: (eventError as Error).message
                            });
                        }
                    }
                }
            }
        } else {
            logWarn('Ignoring webhook payload with unsupported object type', { object: data.object });
        }

        logInfo('Webhook processing summary', {
            processedEntries,
            processedEvents,
            processedContacts,
            skippedEvents,
            hadCriticalFailure
        });

        if (hadCriticalFailure) {
            return NextResponse.json(
                {
                    error: 'Webhook processing partially failed',
                    message: 'One or more webhook operations failed. Returning 500 so Facebook can retry delivery.'
                },
                { status: 500, headers: replay ? { 'x-veo-failure-stage': failureStage } : undefined }
            );
        }

        return NextResponse.json({ success: true });
    } catch (error) {
        logError('Unhandled webhook error', {
            error: (error as Error).message
        });
        return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 });
    }
}
