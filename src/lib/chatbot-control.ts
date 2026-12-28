export const CHATBOT_CONVERSATION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type ChatbotStopReason =
    | 'details_collected'
    | 'opt_out'
    | 'refusal'
    | 'qualified'
    | 'not_qualified'
    | 'converted'
    | 'order_created'
    | 'window_expired'
    | 'manual';

export type ChatbotContactState = {
    studio_review?: import('./studio-review').StudioReview | null;
    sales_progress?: import('@/lib/chatbot-sales-assistant').SalesProgress;
    id?: string;
    page_id: string;
    contact_id: string;
    status: 'active' | 'stopped';
    started_at: string;
    window_expires_at: string;
    collected_details: Record<string, string>;
    missing_details: string[];
    stop_reason: ChatbotStopReason | null;
    stopped_at: string | null;
    last_inbound_at: string | null;
    last_bot_reply_at: string | null;
    detail_collection_target?: number | null;
    collection_round?: number;
    updated_at?: string;
    pause_kind?: 'human_takeover' | 'explicit_hold' | 'ready_for_team' | null;
    last_human_activity_at?: string | null;
    automation_resumed_at?: string | null;
    messenger_history_reset_at?: string | null;
    automation_epoch?: number;
    has_clear_request?: boolean;
    request_type?: 'commercial_video' | 'free_concept' | 'free_script' | null;
    request_evidence?: string | null;
};

/** A reviewed restart acknowledges older staff replies without erasing intake history. */
export function getChatbotHandoffBoundary(state: ChatbotContactState | null | undefined, fallback?: string | null) {
    return state?.automation_resumed_at || state?.started_at || fallback || undefined;
}

export function getChatbotHandoffOptions(state: ChatbotContactState | null | undefined, fallback?: string | null) {
    return {
        humanHandoffSince: getChatbotHandoffBoundary(state, fallback),
        historyResetAt: state?.messenger_history_reset_at
    };
}

type SupabaseLike = {
    from: (table: string) => any;
};

export function isChatbotContactAllowed(
    config: { trial_mode_enabled?: unknown; trial_contact_id?: unknown } | null | undefined,
    contactId: string
): boolean {
    if (!config?.trial_mode_enabled) return true;
    return typeof config.trial_contact_id === 'string' && config.trial_contact_id === contactId;
}

const OPT_OUT_PATTERNS = [
    /\bstop\b/i,
    /\bunsubscribe\b/i,
    /\bremove me\b/i,
    /\bdo not (?:message|contact|text|reply)\b/i,
    /\bdon't (?:message|contact|text|reply)\b/i,
    /\bleave me alone\b/i,
    /\bno more messages?\b/i,
    /\btama na(?: ang)? (?:message|chat)\b/i,
    /\bhuwag (?:mo )?(?:akong )?(?:i-message|imessage|kontakin|kausapin)\b/i
];

const REFUSAL_PATTERNS = [
    /\bnot interested\b/i,
    /\bno thanks?\b/i,
    /\bno thank you\b/i,
    /\bi(?:'m| am) not buying\b/i,
    /\bi (?:do not|don't) want (?:it|this|that|to buy)\b/i,
    /\bpass(?: muna)?\b/i,
    /\bayoko\b/i,
    /\bhindi ako interesado\b/i,
    /\bdi ako interesado\b/i,
    /\bwag na\b/i,
    /\bhuwag na\b/i
];

export function normalizeDetailsToCollect(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const details: string[] = [];
    for (const item of value) {
        if (typeof item !== 'string') continue;
        const normalized = item.trim().replace(/\s+/g, ' ').slice(0, 80);
        const key = normalized.toLowerCase();
        if (!normalized || seen.has(key)) continue;
        seen.add(key);
        details.push(normalized);
        if (details.length >= 20) break;
    }
    return details;
}

export function classifyChatbotStopIntent(
    messageText: string,
    options: { stopOnOptOut: boolean; stopOnRefusal: boolean }
): ChatbotStopReason | null {
    const value = messageText.trim();
    if (!value) return null;
    if (options.stopOnOptOut && OPT_OUT_PATTERNS.some((pattern) => pattern.test(value))) {
        return 'opt_out';
    }
    if (options.stopOnRefusal && REFUSAL_PATTERNS.some((pattern) => pattern.test(value))) {
        return 'refusal';
    }
    return null;
}

export function getMissingChatbotDetails(
    detailsToCollect: string[],
    collectedDetails: Record<string, string>
): string[] {
    const collectedKeys = new Set(
        Object.entries(collectedDetails)
            .filter(([, value]) => isCollectedChatbotDetailValue(value))
            .map(([key]) => key.trim().toLowerCase())
    );
    return normalizeDetailsToCollect(detailsToCollect)
        .filter((detail) => !collectedKeys.has(detail.toLowerCase()));
}

export function normalizeChatbotDetailTargetPercent(value: unknown): number {
    const numeric = Math.round(Number(value));
    return Number.isFinite(numeric) ? Math.min(100, Math.max(1, numeric)) : 100;
}

export function getRequiredChatbotDetailCount(totalDetails: number, targetPercent: unknown): number {
    if (totalDetails <= 0) return 0;
    return Math.max(1, Math.ceil(totalDetails * normalizeChatbotDetailTargetPercent(targetPercent) / 100));
}

export function isCollectedChatbotDetailValue(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 &&
        !/^(?:unknown|not (?:provided|specified|stated|yet provided|yet specified)|n\/?a|null|undefined|pending|tbd|to be (?:confirmed|determined)|not sure|unsure|hindi pa alam)[.!?\s]*$/i.test(value.trim());
}

export function normalizeCollectedChatbotDetails(value: unknown, requestedDetails?: string[]): Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const canonicalKeys = requestedDetails
        ? new Map(normalizeDetailsToCollect(requestedDetails).map(key => [key.toLowerCase(), key]))
        : null;
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
            .filter((entry): entry is [string, string] =>
                isCollectedChatbotDetailValue(entry[1])
            )
            .map(([key, detail]) => [
                canonicalKeys ? canonicalKeys.get(key.trim().toLowerCase()) || '' : key.trim().slice(0, 80),
                detail.trim().slice(0, 500)
            ])
            .filter(([key]) => key.length > 0)
            .slice(0, 20)
    );
}

export async function getChatbotContactState(
    supabase: SupabaseLike,
    pageId: string,
    contactId: string
): Promise<ChatbotContactState | null> {
    const { data, error } = await supabase
        .from('chatbot_contact_states')
        .select('*')
        .eq('page_id', pageId)
        .eq('contact_id', contactId)
        .maybeSingle();
    if (error) throw new Error(error.message || 'Could not load chatbot contact state');
    if (!data) return null;
    return {
        ...data,
        collected_details: normalizeCollectedChatbotDetails(data.collected_details),
        missing_details: normalizeDetailsToCollect(data.missing_details)
    } as ChatbotContactState;
}

export async function saveChatbotContactState(
    supabase: SupabaseLike,
    input: {
        pageId: string;
        contactId: string;
        existingState?: ChatbotContactState | null;
        collectedDetails?: Record<string, string>;
        missingDetails?: string[];
        inboundAt?: string;
        botRepliedAt?: string;
        stopReason?: ChatbotStopReason | null;
        pauseKind?: ChatbotContactState['pause_kind'];
        studioReview?: import('./studio-review').StudioReview;
        humanActivityAt?: string;
        hasClearRequest?: boolean;
        requestType?: ChatbotContactState['request_type'];
        requestEvidence?: string | null;
        now?: Date;
    }
): Promise<void> {
    const now = input.now || new Date();
    // A historical stop can arrive long after the first conversation window.
    // Keep the original event clock without creating an expiry before the row starts.
    const inboundTime = Date.parse(input.inboundAt || '');
    const startedAt = input.existingState?.started_at ||
        (input.stopReason && inboundTime < now.getTime() ? new Date(inboundTime).toISOString() : now.toISOString());
    const activityAnchor = input.inboundAt || startedAt;
    const activityAnchorTime = new Date(activityAnchor).getTime();
    const expiresAt = Number.isFinite(activityAnchorTime)
        ? new Date(Math.max(Date.parse(startedAt), activityAnchorTime + CHATBOT_CONVERSATION_WINDOW_MS)).toISOString()
        : new Date(now.getTime() + CHATBOT_CONVERSATION_WINDOW_MS).toISOString();
    // Updating details must not implicitly restart a stopped conversation.
    const stopReason = input.stopReason || (
        input.existingState?.status === 'stopped' ? input.existingState.stop_reason || 'manual' : null
    );
    const payload = {
        page_id: input.pageId,
        contact_id: input.contactId,
        status: stopReason ? 'stopped' : 'active',
        started_at: startedAt,
        window_expires_at: expiresAt,
        collected_details: normalizeCollectedChatbotDetails({
            ...(input.existingState?.collected_details || {}),
            ...(input.collectedDetails || {})
        }),
        missing_details: normalizeDetailsToCollect(input.missingDetails || input.existingState?.missing_details || []),
        stop_reason: stopReason,
        stopped_at: stopReason ? input.existingState?.stopped_at || now.toISOString() : null,
        last_inbound_at: input.inboundAt || input.existingState?.last_inbound_at || null,
        last_bot_reply_at: input.botRepliedAt || input.existingState?.last_bot_reply_at || null,
        updated_at: now.toISOString(),
        ...(input.studioReview ? { studio_review: input.studioReview } : {}),
        ...(input.pauseKind !== undefined ? { pause_kind: input.pauseKind } : {}),
        ...(input.humanActivityAt ? { last_human_activity_at: input.humanActivityAt } : {}),
        ...(input.hasClearRequest !== undefined ? { has_clear_request: input.hasClearRequest } : {}),
        ...(input.requestType !== undefined ? { request_type: input.requestType } : {}),
        ...(input.requestEvidence !== undefined ? { request_evidence: input.requestEvidence } : {})
    };
    const query = supabase.from('chatbot_contact_states');
    const conditionalUpdate = input.existingState && (!stopReason || stopReason === 'details_collected' ||
        (input.pauseKind === undefined && stopReason === input.existingState.stop_reason));
    let result;
    if (conditionalUpdate) {
        // A worker or a person may have stopped this row since it was read.
        // Intake completion and photo updates must not replace a human stop.
        let update = query.update(payload).eq('page_id', input.pageId).eq('contact_id', input.contactId)
            .eq('status', input.existingState!.status);
        if (input.existingState!.status === 'stopped') update = update.eq('stop_reason', input.existingState!.stop_reason);
        if (input.existingState!.updated_at) update = update.eq('updated_at', input.existingState!.updated_at);
        result = input.studioReview ? await update.select('contact_id').maybeSingle() : await update;
    } else {
        const insert = query.upsert(payload, {
            onConflict: 'page_id,contact_id',
            ...((!stopReason || stopReason === 'details_collected') && !input.existingState ? { ignoreDuplicates: true } : {})
        });
        result = input.studioReview ? await insert.select('contact_id').maybeSingle() : await insert;
    }
    const { error } = result;
    if (error) throw new Error(error.message || 'Could not save chatbot contact state');
    if (input.studioReview && !result.data) throw new Error('Concurrent script review change');
}

export function getChatbotStateStopReason(
    state: ChatbotContactState | null,
    now: Date = new Date()
): ChatbotStopReason | null {
    if (!state) return null;
    if (state.status === 'stopped') return state.stop_reason || 'manual';
    const expiresAt = new Date(state.window_expires_at).getTime();
    if (!Number.isFinite(expiresAt) || now.getTime() >= expiresAt) return 'window_expired';
    return null;
}
