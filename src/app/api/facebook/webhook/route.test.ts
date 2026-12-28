import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
    getSupabaseAdmin: vi.fn(),
    salesStop: vi.fn(),
    syncMessengerStageHistory: vi.fn(),
    captureContactAdSource: vi.fn().mockResolvedValue(undefined),
    captureStandaloneAdReferral: vi.fn().mockResolvedValue(undefined),
    verifyWebhookSignature: vi.fn(),
    generateVerifyToken: vi.fn(),
    sendMessage: vi.fn(),
    sendMessengerMediaAttachment: vi.fn(),
    sendMessengerGenericCarousel: vi.fn(),
    getUserProfile: vi.fn(),
    getConversationForPsid: vi.fn(),
    analyzeInboundCustomerImages: vi.fn(),
    generateChatbotResponse: vi.fn(),
    extractChatbotContactDetails: vi.fn(),
    getReadyChatbotDriveFilesForDocuments: vi.fn(),
    handleFollowUpWorkflowContactReply: vi.fn(),
    triggerReplyWorkflowAutomations: vi.fn(),
    stopWorkflowAutomationsFromPageMessage: vi.fn()
}));

vi.mock('@/lib/supabase', () => ({
    getSupabaseAdmin: mocks.getSupabaseAdmin
}));
vi.mock('@/lib/chatbot-sales-stop', () => ({ getChatbotSalesStopReason: mocks.salesStop }));
vi.mock('@/lib/messenger-stage-sync', () => ({ syncMessengerStageHistory: mocks.syncMessengerStageHistory }));
vi.mock('@/lib/ad-attribution', () => ({ captureContactAdSource: mocks.captureContactAdSource, captureStandaloneAdReferral: mocks.captureStandaloneAdReferral }));

vi.mock('@/lib/facebook', () => ({
    verifyWebhookSignature: mocks.verifyWebhookSignature,
    generateVerifyToken: mocks.generateVerifyToken,
    sendMessage: mocks.sendMessage,
    sendMessengerMediaAttachment: mocks.sendMessengerMediaAttachment,
    sendMessengerGenericCarousel: mocks.sendMessengerGenericCarousel,
    getUserProfile: mocks.getUserProfile,
    getConversationForPsid: mocks.getConversationForPsid
}));

vi.mock('@/lib/placeholders', () => ({
    replaceTemplateVariables: vi.fn((template: string) => template)
}));

vi.mock('@/lib/chatbot-media', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/lib/chatbot-media')>(),
    analyzeInboundCustomerImages: mocks.analyzeInboundCustomerImages
}));

vi.mock('@/lib/chatbot', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/lib/chatbot')>(),
    generateChatbotResponse: mocks.generateChatbotResponse,
    extractChatbotContactDetails: mocks.extractChatbotContactDetails
}));

vi.mock('@/lib/chatbot-drive-folders', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/lib/chatbot-drive-folders')>(),
    getReadyChatbotDriveFilesForDocuments: mocks.getReadyChatbotDriveFilesForDocuments
}));

vi.mock('@/lib/workflow-automations', () => ({
    handleFollowUpWorkflowContactReply: mocks.handleFollowUpWorkflowContactReply,
    triggerReplyWorkflowAutomations: mocks.triggerReplyWorkflowAutomations,
    stopWorkflowAutomationsFromPageMessage: mocks.stopWorkflowAutomationsFromPageMessage
}));

import { GET, POST } from './route';

function createWebhookVerificationRequest(verifyToken: string): NextRequest {
    const nextUrl = new URL('http://localhost:3000/api/facebook/webhook');
    nextUrl.searchParams.set('hub.mode', 'subscribe');
    nextUrl.searchParams.set('hub.verify_token', verifyToken);
    nextUrl.searchParams.set('hub.challenge', 'facebook-challenge');
    return { nextUrl } as unknown as NextRequest;
}

describe('GET /api/facebook/webhook', () => {
    beforeEach(() => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('FACEBOOK_APP_SECRET', 'app-secret');
        vi.stubEnv('FACEBOOK_CLIENT_ID', '123456789');
        vi.stubEnv('FACEBOOK_WEBHOOK_VERIFY_TOKEN', 'configured-verify-token');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('verifies Meta using the configured environment token', async () => {
        const response = await GET(createWebhookVerificationRequest('configured-verify-token'));

        expect(response.status).toBe(200);
        expect(await response.text()).toBe('facebook-challenge');
    });

    it('rejects the previous hardcoded test token', async () => {
        const response = await GET(createWebhookVerificationRequest('TEST_TOKEN'));

        expect(response.status).toBe(403);
    });

    it('fails clearly when the verify token is missing', async () => {
        vi.stubEnv('FACEBOOK_WEBHOOK_VERIFY_TOKEN', '');
        const response = await GET(createWebhookVerificationRequest('anything'));

        expect(response.status).toBe(500);
    });
});

function createWebhookRequest(payload?: Record<string, unknown>): NextRequest {
    const defaultPayload = {
        object: 'page',
        entry: [
            {
                id: 'fb_page_1',
                messaging: [
                    {
                        sender: { id: 'contact_psid_1' },
                        recipient: { id: 'fb_page_1' },
                        timestamp: 1700000000000,
                        message: { mid: 'mid.1', text: 'hello there' }
                    }
                ]
            }
        ]
    };

    return new Request('http://localhost:3000/api/facebook/webhook', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload ?? defaultPayload)
    }) as unknown as NextRequest;
}

function createSupabaseMock(options?: {
    deliveryStage?: string;
    welcomeConfig?: {
        enabled: boolean;
        message_text: string;
        buttons: Array<{ type: string; text: string; url?: string; payload?: string }>;
    };
    existingContact?: {
        id: string;
        last_inbound_at?: string;
        name?: string | null;
        profile_pic?: string | null;
    } | null;
}) {
    const pageSingle = vi.fn().mockResolvedValue({
        data: {
            id: 'page_row_1',
            access_token: 'page_access_token_1'
        },
        error: null
    });
    const pageEq = vi.fn().mockReturnValue({ single: pageSingle });
    const pageSelect = vi.fn().mockReturnValue({ eq: pageEq });

    let savedContact: Record<string, unknown> | null = options?.existingContact ?? null;
    const stopWrites: Record<string, unknown>[] = [];
    const existingContactMaybeSingle = vi.fn().mockImplementation(async () => ({
        data: savedContact,
        error: null
    }));
    const existingContactEqPsid = vi.fn().mockReturnValue({ maybeSingle: existingContactMaybeSingle });
    const existingContactEqPage = vi.fn().mockReturnValue({ eq: existingContactEqPsid });
    const contactsSelect = vi.fn().mockReturnValue({ eq: existingContactEqPage });

    const contactsUpsertSingle = vi.fn().mockResolvedValue({
        data: {
            id: 'contact_row_1',
            name: 'Jane Contact'
        },
        error: null
    });
    const contactsUpsertSelect = vi.fn().mockReturnValue({ single: contactsUpsertSingle, maybeSingle: contactsUpsertSingle });
    const contactsUpsert = vi.fn().mockImplementation(() => {
        savedContact ||= { id: 'contact_row_1', name: 'Jane Contact',
            pipeline_stage: options?.deliveryStage || 'engaged', pipeline_stage_source: 'system' };
        return { select: contactsUpsertSelect };
    });

    const updateChain: any = { eq: () => updateChain,
        then: (resolve: any) => Promise.resolve({ error: null }).then(resolve) };
    const contactsUpdate = vi.fn().mockReturnValue(updateChain);

    const welcomeSingle = vi.fn().mockResolvedValue({
        data: options?.welcomeConfig ?? {
            enabled: false,
            message_text: '',
            buttons: []
        },
        error: null
    });
    const welcomeEq = vi.fn().mockReturnValue({ single: welcomeSingle, maybeSingle: welcomeSingle });
    const welcomeSelect = vi.fn().mockReturnValue({ eq: welcomeEq });

    const interactionsInsert = vi.fn().mockResolvedValue({ error: null });
    const interactionsSelectEqFromContact = vi.fn().mockResolvedValue({
        data: [{ hour_of_day: 22 }],
        error: null
    });
    const interactionsSelectEqContact = vi.fn().mockReturnValue({ eq: interactionsSelectEqFromContact });
    const interactionsSelect = vi.fn().mockReturnValue({ eq: interactionsSelectEqContact });

    const from = vi.fn((table: string) => {
        if (table === 'chatbot_contact_states' || table === 'chatbot_follow_up_jobs') {
            const chain: any = { select: () => chain, eq: () => chain, lt: () => chain, in: () => chain,
                maybeSingle: async () => ({ data: null, error: null }),
                upsert: async (payload: Record<string, unknown>) => { stopWrites.push(payload); return { error: null }; },
                update: () => chain,
                then: (resolve: any) => Promise.resolve({ error: null }).then(resolve) };
            return chain;
        }
        if (table === 'pages') {
            return {
                select: pageSelect
            };
        }

        if (table === 'contacts') {
            return {
                select: contactsSelect,
                upsert: contactsUpsert,
                update: contactsUpdate
            };
        }

        if (table === 'welcome_messages') {
            return {
                select: welcomeSelect
            };
        }

        if (table === 'contact_interactions') {
            return {
                insert: interactionsInsert,
                select: interactionsSelect
            };
        }

        throw new Error(`Unexpected table: ${table}`);
    });

    return {
        from,
        contactsUpsert,
        stopWrites
    };
}

function createPhotoChatbotSupabaseMock(options: {
    studioReview?: import('@/lib/studio-review').StudioReview;
    pipelineStage?: string;
    pipelineSource?: string;
    stopReason?: string;
    detailsToCollect?: string[];
    deliveryStage?: string;
    knownContact?: boolean;
    firstInteractionAt?: string;
    outboundSource?: string;
    attributionError?: string;
    knowledgeSource?: string;
    activeState?: boolean;
    historyResetAt?: string;
    detailTarget?: number;
    commercialVideo?: boolean;
    savedRequest?: boolean;
    savedRequestType?: 'commercial_video' | 'free_concept' | 'free_script' | null;
    savedRequestEvidence?: string | null;
    automationEpoch?: number;
    collectedDetails?: Record<string, string>;
} = {}) {
    const pipelineStage = options.pipelineStage || 'engaged';
    const followUpCancelLt = vi.fn();
    const followUpJobsUpsert = vi.fn().mockResolvedValue({ error: null });
    const contactStateUpsert = vi.fn().mockResolvedValue({ error: null });
    const outboundEventsUpsert = vi.fn().mockResolvedValue({ error: null });
    const interruptionEventsUpsert = vi.fn().mockResolvedValue({ error: null });
    const replyEventUpdate = vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) });
    const welcomeSelect = vi.fn(() => {
        throw new Error('Photo chatbot handling should bypass the welcome lookup');
    });
    const chatbotConfig = {
        page_id: 'page_row_1',
        knowledge_source_page_id: options.knowledgeSource || null,
        enabled: true,
        trial_mode_enabled: false,
        trial_contact_id: null,
        instructions: 'Help the customer.',
        fallback_reply: 'A teammate will reply soon.',
        model: 'test-model',
        rag_enabled: false,
        follow_up_prompt: '',
        details_to_collect: options.detailsToCollect || [],
        details_completion_percent: 100,
        bot_dos: '',
        bot_donts: '',
        follow_up_enabled: false,
        follow_up_quick_delays_minutes: [],
        follow_up_best_time_days: [],
        follow_up_messages: [],
        follow_up_ai_instructions: 'Keep it personal.',
        follow_up_utility_template_name: 'acct_followup_v1',
        follow_up_utility_template_language: 'en_US',
        follow_up_utility_text: 'Following up',
        follow_up_media_asset_id: null,
        split_messages: false,
        max_message_parts: 1,
        stop_when_details_collected: false,
        stop_on_opt_out: true,
        stop_on_refusal: true,
        stop_on_qualified: true,
        stop_on_not_qualified: true,
        stop_on_converted: true,
        stop_on_order_created: true,
        commercial_video_intake_enabled: options.commercialVideo || false,
        policy_revision: 1
    };

    const from = vi.fn((table: string) => {
        if (table === 'veo_video_projects' || table === 'veo_video_settings') {
            const chain = {select:()=>chain,eq:()=>chain,not:()=>chain,
                maybeSingle:async()=>({data:table==='veo_video_settings'?{enabled:true}:null})};
            return chain;
        }
        if (table === 'pages') {
            return {
                select: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                        single: vi.fn().mockResolvedValue({
                            data: { id: 'page_row_1', name: 'Test Page', access_token: 'page_access_token_1' },
                            error: null
                        })
                    })
                })
            };
        }
        if (table === 'contacts') {
            return {
                select: vi.fn((columns: string) => ({
                    eq: vi.fn().mockReturnValue({
                        eq: vi.fn().mockReturnValue({
                            maybeSingle: vi.fn().mockResolvedValue({
                                data: columns.startsWith('pipeline_stage') ? {
                                    pipeline_stage: options.deliveryStage || pipelineStage,
                                    pipeline_stage_source: options.pipelineSource || 'chatbot'
                                } : options.knownContact ? { id: 'contact_row_1', name: 'Photo Contact', pipeline_stage: pipelineStage,
                                    first_interaction_at: options.firstInteractionAt } : null,
                                error: null
                            })
                        })
                    })
                })),
                upsert: vi.fn().mockReturnValue({
                    select: vi.fn().mockReturnValue({
                        maybeSingle: vi.fn().mockResolvedValue({
                            data: { id: 'contact_row_1', name: 'Photo Contact', pipeline_stage: pipelineStage }, error: null
                        }),
                        single: vi.fn().mockResolvedValue({
                            data: {
                                id: 'contact_row_1', name: 'Photo Contact',
                                pipeline_stage: pipelineStage,
                                pipeline_stage_source: options.pipelineSource || 'chatbot'
                            },
                            error: null
                        })
                    })
                }),
                update: vi.fn(() => {
                    const chain: any = { eq: () => chain, then: (resolve: any) => Promise.resolve({ error: null }).then(resolve) };
                    return chain;
                })
            };
        }
        if (table === 'chatbot_configs') {
            return {
                select: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                        maybeSingle: vi.fn().mockResolvedValue({ data: chatbotConfig, error: null })
                    })
                })
            };
        }
        if (table === 'chatbot_follow_up_jobs') {
            const chain: any = { eq: () => chain,
                lt: (key: string, value: unknown) => { followUpCancelLt(key, value); return chain; },
                in: async () => ({ error: null }) };
            return {
                update: vi.fn().mockReturnValue(chain),
                upsert: followUpJobsUpsert
            };
        }
        if (table === 'chatbot_contact_states') {
            return {
                select: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                        eq: vi.fn().mockReturnValue({
                            maybeSingle: vi.fn().mockResolvedValue({
                                data: options.stopReason ? {
                                    status: 'stopped', stop_reason: options.stopReason,
                                    collected_details: { address: 'Saved address' },
                                    missing_details: [], started_at: '2026-10-04T09:00:00Z'
                                } : options.activeState ? {
                                    status: 'active', collected_details: options.collectedDetails || {}, missing_details: ['Name', 'Budget'],
                                    studio_review: options.studioReview,
                                    detail_collection_target: options.detailTarget,
                                    window_expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
                                    started_at: '2026-10-04T09:00:00Z',
                                    has_clear_request: options.savedRequest,
                                    request_type: options.savedRequestType,
                                    request_evidence: options.savedRequestEvidence,
                                    automation_epoch: options.automationEpoch,
                                    messenger_history_reset_at: options.historyResetAt
                                } : null,
                                error: null
                            })
                        })
                    })
                }),
                update: (payload: unknown) => {
                    contactStateUpsert(payload, { conditionalUpdate: true });
                    const chain: any = { eq: () => chain, select: () => chain,
                        maybeSingle: async () => ({ data: { contact_id: 'contact_row_1' }, error: null }),
                        then: (resolve: any) => Promise.resolve({ error: null }).then(resolve) };
                    return chain;
                },
                upsert: contactStateUpsert
            };
        }
        if (table === 'chatbot_interruption_events') return { upsert: interruptionEventsUpsert };
        if (table === 'chatbot_reply_events') {
            return {
                insert: vi.fn().mockResolvedValue({ error: null }),
                update: replyEventUpdate
            };
        }
        if (table === 'outbound_message_events') {
            const chain: any = { select: () => chain, eq: () => chain,
                maybeSingle: async () => ({
                    data: options.outboundSource ? { source_type: options.outboundSource } : null,
                    error: options.attributionError ? { message: options.attributionError } : null
                }) };
            return { ...chain, upsert: outboundEventsUpsert };
        }
        if (table === 'contact_interactions') {
            return {
                insert: vi.fn().mockResolvedValue({ error: null }),
                select: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                        eq: vi.fn().mockResolvedValue({ data: [{ hour_of_day: 22 }], error: null })
                    })
                })
            };
        }
        if (table === 'welcome_messages') return { select: welcomeSelect };
        throw new Error(`Unexpected table: ${table}`);
    });

    return { from, welcomeSelect, contactStateUpsert, replyEventUpdate, outboundEventsUpsert, followUpCancelLt, followUpJobsUpsert, chatbotConfig };
}

function createCustomerPhotoRequest(text?: string) {
    return createWebhookRequest({
        object: 'page',
        entry: [{
            id: 'fb_page_1',
            messaging: [{
                sender: { id: 'contact_psid_1' },
                recipient: { id: 'fb_page_1' },
                timestamp: 1791108000000,
                message: {
                    mid: 'mid.photo', text,
                    attachments: [{ type: 'image', payload: { url: 'https://cdn.example.test/receipt.jpg' } }]
                }
            }]
        }]
    });
}

function createSupabaseMockWithFirstInteractionColumnFailure() {
    const pageSingle = vi.fn().mockResolvedValue({
        data: {
            id: 'page_row_1',
            access_token: 'page_access_token_1'
        },
        error: null
    });
    const pageEq = vi.fn().mockReturnValue({ single: pageSingle });
    const pageSelect = vi.fn().mockReturnValue({ eq: pageEq });

    const existingContactMaybeSingle = vi.fn().mockResolvedValue({
        data: null,
        error: null
    });
    const existingContactEqPsid = vi.fn().mockReturnValue({ maybeSingle: existingContactMaybeSingle });
    const existingContactEqPage = vi.fn().mockReturnValue({ eq: existingContactEqPsid });
    const contactsSelect = vi.fn().mockReturnValue({ eq: existingContactEqPage });

    const contactsUpsert = vi.fn()
        .mockReturnValueOnce({
            select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                    data: null,
                    error: {
                        message: "Could not find the 'first_interaction_at' column of 'contacts' in the schema cache"
                    }
                })
            })
        })
        .mockReturnValueOnce({
            select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                    data: {
                        id: 'contact_row_2',
                        name: 'Fallback Contact'
                    },
                    error: null
                })
            })
        });

    const contactsUpdateEq = vi.fn().mockResolvedValue({ error: null });
    const contactsUpdate = vi.fn().mockReturnValue({ eq: contactsUpdateEq });

    const welcomeSingle = vi.fn().mockResolvedValue({
        data: {
            enabled: false,
            message_text: '',
            buttons: []
        },
        error: null
    });
    const welcomeEq = vi.fn().mockReturnValue({ single: welcomeSingle, maybeSingle: welcomeSingle });
    const welcomeSelect = vi.fn().mockReturnValue({ eq: welcomeEq });

    const interactionsInsert = vi.fn().mockResolvedValue({ error: null });
    const interactionsSelectEqFromContact = vi.fn().mockResolvedValue({
        data: [{ hour_of_day: 22 }],
        error: null
    });
    const interactionsSelectEqContact = vi.fn().mockReturnValue({ eq: interactionsSelectEqFromContact });
    const interactionsSelect = vi.fn().mockReturnValue({ eq: interactionsSelectEqContact });

    const from = vi.fn((table: string) => {
        if (table === 'pages') {
            return {
                select: pageSelect
            };
        }

        if (table === 'contacts') {
            return {
                select: contactsSelect,
                upsert: contactsUpsert,
                update: contactsUpdate
            };
        }

        if (table === 'welcome_messages') {
            return {
                select: welcomeSelect
            };
        }

        if (table === 'contact_interactions') {
            return {
                insert: interactionsInsert,
                select: interactionsSelect
            };
        }

        throw new Error(`Unexpected table: ${table}`);
    });

    return {
        from,
        contactsUpsert
    };
}

function createSupabaseMockWithGenericUpsertFailure() {
    const pageSingle = vi.fn().mockResolvedValue({
        data: {
            id: 'page_row_1',
            access_token: 'page_access_token_1'
        },
        error: null
    });
    const pageEq = vi.fn().mockReturnValue({ single: pageSingle });
    const pageSelect = vi.fn().mockReturnValue({ eq: pageEq });

    const existingContactMaybeSingle = vi.fn().mockResolvedValue({
        data: null,
        error: null
    });
    const existingContactEqPsid = vi.fn().mockReturnValue({ maybeSingle: existingContactMaybeSingle });
    const existingContactEqPage = vi.fn().mockReturnValue({ eq: existingContactEqPsid });
    const contactsSelect = vi.fn().mockReturnValue({ eq: existingContactEqPage });

    const contactsUpsert = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
                data: null,
                error: {
                    message: 'insert/update failed due to transient database issue'
                }
            })
        })
    });

    const contactsInsert = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
                data: {
                    id: 'contact_row_inserted',
                    name: 'Broken Contact'
                },
                error: null
            })
        })
    });

    const contactsUpdate = vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) });

    const from = vi.fn((table: string) => {
        if (table === 'pages') {
            return {
                select: pageSelect
            };
        }

        if (table === 'contacts') {
            return {
                select: contactsSelect,
                upsert: contactsUpsert,
                insert: contactsInsert,
                update: contactsUpdate
            };
        }

        if (table === 'welcome_messages') {
            return {
                select: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                        single: vi.fn().mockResolvedValue({
                            data: {
                                enabled: false,
                                message_text: '',
                                buttons: []
                            },
                            error: null
                        }),
                        maybeSingle: vi.fn().mockResolvedValue({
                            data: {
                                enabled: false,
                                message_text: '',
                                buttons: []
                            },
                            error: null
                        })
                    })
                })
            };
        }

        if (table === 'contact_interactions') {
            return {
                insert: vi.fn().mockResolvedValue({ error: null }),
                select: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                        eq: vi.fn().mockResolvedValue({ data: [], error: null })
                    })
                })
            };
        }

        throw new Error(`Unexpected table: ${table}`);
    });

    return {
        from,
        contactsUpsert,
        contactsInsert
    };
}

describe('POST /api/facebook/webhook', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.salesStop.mockReset().mockResolvedValue(null);
        mocks.syncMessengerStageHistory.mockReset().mockResolvedValue({ events: 0, applied: 0 });
        vi.stubEnv('NODE_ENV', 'test');
        mocks.handleFollowUpWorkflowContactReply.mockResolvedValue({
            checked: 0,
            scheduled: 0,
            continued: 0,
            reset: 0,
            sent: 0,
            stopped: 0,
            completed: 0,
            skipped: 0,
            errors: 0
        });
        mocks.triggerReplyWorkflowAutomations.mockResolvedValue({
            checked: 0,
            sent: 0,
            stopped: 0,
            skipped: 0,
            errors: 0
        });
        mocks.stopWorkflowAutomationsFromPageMessage.mockResolvedValue({
            checked: 0,
            stopped: 0,
            skipped: 0
        });
        mocks.getConversationForPsid.mockResolvedValue({ messages: { data: [] } });
        mocks.analyzeInboundCustomerImages.mockResolvedValue('A payment receipt showing PHP 150.');
        mocks.generateChatbotResponse.mockReset().mockResolvedValue({
            reply: 'Thanks, I can see the PHP 150 receipt.',
            messages: ['Thanks, I can see the PHP 150 receipt.'],
            knowledge: [],
            collected_details: {},
            missing_details: [],
            details_complete: false
        });
        mocks.sendMessage.mockResolvedValue({ message_id: 'mid.reply' });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function replayMessage(timestamp: unknown, text = 'Hello', time?: number) {
        const { veoEventReplay } = await import('@/lib/veo-event-context');
        return veoEventReplay.run(true, () => POST(createWebhookRequest({
            object: 'page', entry: [{ id: 'fb_page_1', time, messaging: [{
                sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' },
                timestamp, message: { mid: 'history.1', text }
            }] }]
        })));
    }

    it.each(['expired', 'superseded', 'entry time'])('retains evidence without outreach or clock changes on %s replay', async mode => {
        const timestamp = Date.now() - (mode === 'superseded' ? 5000 : 86400000);
        const db = createSupabaseMock({ existingContact: { id: 'contact_row_1',
            last_inbound_at: new Date(mode === 'superseded' ? Date.now() : timestamp).toISOString() } });
        mocks.getSupabaseAdmin.mockReturnValue(db);
        expect((await replayMessage(mode === 'entry time' ? undefined : timestamp, 'Hello', timestamp)).status).toBe(200);
        expect(mocks.captureContactAdSource).toHaveBeenCalledWith(db, expect.objectContaining({
            event: expect.objectContaining({ timestamp })
        }));
        expect(db.contactsUpsert).not.toHaveBeenCalled();
        expect(mocks.getUserProfile).not.toHaveBeenCalled();
        expect(mocks.getConversationForPsid).not.toHaveBeenCalled();
        expect(mocks.handleFollowUpWorkflowContactReply).not.toHaveBeenCalled();
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('retains a missing historical contact without overwriting a concurrent insert', async () => {
        const db = createSupabaseMock({ welcomeConfig: { enabled: true, message_text: 'Hello', buttons: [] } });
        mocks.getSupabaseAdmin.mockReturnValue(db);
        expect((await replayMessage(1700000000000)).status).toBe(200);
        expect(db.contactsUpsert).toHaveBeenCalledWith(expect.objectContaining({
            last_inbound_at: '2023-11-14T22:13:20.000Z'
        }), { onConflict: 'page_id,psid', ignoreDuplicates: true });
        expect(mocks.captureContactAdSource).toHaveBeenCalledOnce();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('honors an opt-out during historical recovery', async () => {
        const db = createSupabaseMock({ existingContact: { id: 'contact_row_1' } });
        mocks.getSupabaseAdmin.mockReturnValue(db);
        expect((await replayMessage(1700000000000, 'STOP')).status).toBe(200);
        expect(db.stopWrites).toContainEqual(expect.objectContaining({ status: 'stopped', stop_reason: 'opt_out' }));
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('keeps malformed times and failed evidence writes available for review', async () => {
        const db = createSupabaseMock({ existingContact: { id: 'contact_row_1' } });
        mocks.getSupabaseAdmin.mockReturnValue(db);
        const invalid = await replayMessage('bad');
        expect(invalid.status).toBe(500);
        expect(invalid.headers.get('x-veo-failure-stage')).toBe('timestamp');
        mocks.captureContactAdSource.mockRejectedValueOnce(Error('private'));
        const failed = await replayMessage(1700000000000);
        expect(failed.status).toBe(500);
        expect(failed.headers.get('x-veo-failure-stage')).toBe('ad_source');
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('still processes current customer messages in the workspace', async () => {
        const db = createSupabaseMock({ existingContact: { id: 'contact_row_1', name: 'Jane Contact' } });
        mocks.getSupabaseAdmin.mockReturnValue(db);
        expect((await replayMessage(Date.now() - 5000)).status).toBe(200);
        expect(mocks.handleFollowUpWorkflowContactReply).toHaveBeenCalledOnce();
    });

    it('retains a bare ad referral without creating a lead, welcoming, or replying', async () => {
        const supabase = createSupabaseMock(); mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const referral = { sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' }, timestamp: 1700000000000, referral: { source: 'ADS', ad_id: '123' } };
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [referral] }] }));
        expect(response.status).toBe(200); expect(mocks.captureStandaloneAdReferral).toHaveBeenCalledWith(supabase, 'page_row_1', 'fb_page_1', referral);
        expect(mocks.getUserProfile).not.toHaveBeenCalled(); expect(mocks.sendMessage).not.toHaveBeenCalled(); expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
    });

    it('creates new contacts and enriches profile from Facebook on first inbound message', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Jane Contact',
            profile_pic: 'https://example.com/jane.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.getUserProfile).toHaveBeenCalledWith(
            'contact_psid_1',
            'page_access_token_1',
            { timeoutMs: 2500 }
        );

        expect(supabase.contactsUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                page_id: 'page_row_1',
                psid: 'contact_psid_1',
                name: 'Jane Contact',
                profile_pic: 'https://example.com/jane.jpg'
            }),
            {
                onConflict: 'page_id,psid'
            }
        );
    });

    it('refreshes existing contacts that are missing names', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: null,
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Recovered Contact Name',
            profile_pic: 'https://example.com/recovered.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.getUserProfile).toHaveBeenCalledWith(
            'contact_psid_1',
            'page_access_token_1',
            { timeoutMs: 2500 }
        );

        expect(supabase.contactsUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                page_id: 'page_row_1',
                psid: 'contact_psid_1',
                name: 'Recovered Contact Name',
                profile_pic: 'https://example.com/recovered.jpg'
            }),
            {
                onConflict: 'page_id,psid'
            }
        );
    });

    it('refreshes existing contacts that still have placeholder Unknown Name values', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: 'Unknown Name',
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Recovered Contact Name',
            profile_pic: 'https://example.com/recovered.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.getUserProfile).toHaveBeenCalledWith(
            'contact_psid_1',
            'page_access_token_1',
            { timeoutMs: 2500 }
        );

        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload.name).toBe('Recovered Contact Name');
        expect(payload.profile_pic).toBe('https://example.com/recovered.jpg');
    });

    it('clears existing Messenger Contact placeholders when no real name is available', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: 'MESSENGER CONTACT',
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'MESSENGER CONTACT',
            profile_pic: 'https://example.com/recovered.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);

        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload.name).toBeNull();
        expect(payload.profile_pic).toBe('https://example.com/recovered.jpg');
    });

    it('uses webhook sender names when profile lookup only returns Messenger Contact', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: null,
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Messenger Contact',
            profile_pic: 'https://example.com/recovered.jpg'
        });

        const response = await POST(createWebhookRequest({
            object: 'page',
            entry: [
                {
                    id: 'fb_page_1',
                    messaging: [
                        {
                            sender: { id: 'contact_psid_1', name: 'Real Sender Name' },
                            recipient: { id: 'fb_page_1' },
                            timestamp: 1700000000000,
                            message: { mid: 'mid.1', text: 'hello there' }
                        }
                    ]
                }
            ]
        }));

        expect(response.status).toBe(200);
        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload.name).toBe('Real Sender Name');
        expect(payload.profile_pic).toBe('https://example.com/recovered.jpg');
    });

    it('immediately uses the conversation participant name when profile lookup has no usable name', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: null,
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Messenger Contact'
        });
        mocks.getConversationForPsid.mockResolvedValue({
            id: 'conversation_1',
            participants: {
                data: [
                    { id: 'fb_page_1', name: 'Business Page' },
                    { id: 'contact_psid_1', name: 'Immediate Real Name' }
                ]
            },
            messages: { data: [] }
        });

        const response = await POST(createWebhookRequest());

        expect(response.status).toBe(200);
        expect(mocks.getConversationForPsid).toHaveBeenCalledWith(
            'fb_page_1',
            'contact_psid_1',
            'page_access_token_1',
            { throwOnError: true, timeoutMs: 2500 }
        );
        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload.name).toBe('Immediate Real Name');
    });

    it('does not persist placeholder UNKNOWN name values from profile fetch', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: null,
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'UNKNOWN',
            profile_pic: 'https://example.com/recovered.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);

        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload).not.toHaveProperty('name');
        expect(payload.profile_pic).toBe('https://example.com/recovered.jpg');
    });

    it('constructs contact name from first_name and last_name when combined name is missing', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            first_name: 'Maria',
            last_name: 'Santos',
            profile_pic: 'https://example.com/maria.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.getUserProfile).toHaveBeenCalledWith(
            'contact_psid_1',
            'page_access_token_1',
            { timeoutMs: 2500 }
        );

        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload.name).toBe('Maria Santos');
    });
    it('stores an inbound seconds timestamp as its real inquiry date', async () => {
        const supabase = createSupabaseMock(); mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const seconds = Math.floor((Date.now() - 10000) / 1000);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' }, timestamp: seconds,
            message: { mid: 'seconds-inquiry', text: 'How much?' }
        }] }] }));
        expect(response.status).toBe(200);
        expect(supabase.contactsUpsert.mock.calls[0][0].first_interaction_at).toBe(new Date(seconds * 1000).toISOString());
    });

    it('retries contact upsert without first_interaction_at when schema is older', async () => {
        const supabase = createSupabaseMockWithFirstInteractionColumnFailure();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Fallback Contact',
            profile_pic: 'https://example.com/fallback.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(supabase.contactsUpsert).toHaveBeenCalledTimes(2);

        const firstPayload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        const secondPayload = supabase.contactsUpsert.mock.calls[1][0] as Record<string, unknown>;

        expect(firstPayload).toHaveProperty('first_interaction_at');
        expect(secondPayload).not.toHaveProperty('first_interaction_at');
    });

    it('falls back to insert for new contact when upsert fails unexpectedly', async () => {
        const supabase = createSupabaseMockWithGenericUpsertFailure();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Broken Contact',
            profile_pic: 'https://example.com/broken.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(supabase.contactsUpsert).toHaveBeenCalledTimes(1);
        expect(supabase.contactsInsert).toHaveBeenCalledTimes(1);
    });

    it('ingests inbound standby events so contacts appear without manual sync', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Standby Contact',
            profile_pic: 'https://example.com/standby.jpg'
        });

        const response = await POST(createWebhookRequest({
            object: 'page',
            entry: [
                {
                    id: 'fb_page_1',
                    standby: [
                        {
                            sender: { id: 'contact_psid_1' },
                            recipient: { id: 'fb_page_1' },
                            timestamp: 1700000000000,
                            message: { mid: 'mid.2', text: 'hi from standby' }
                        }
                    ]
                }
            ]
        }));
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.getUserProfile).toHaveBeenCalledWith(
            'contact_psid_1',
            'page_access_token_1',
            { timeoutMs: 2500 }
        );
        expect(supabase.contactsUpsert).toHaveBeenCalledTimes(1);
    });

    it('analyzes and replies to an image-only first message instead of sending only a welcome', async () => {
        const supabase = createPhotoChatbotSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Photo Contact'
        });
        mocks.getConversationForPsid.mockResolvedValue({
            id: 'conversation_1',
            participants: { data: [{ id: 'contact_psid_1', name: 'Photo Contact' }] },
            messages: {
                data: [{
                    id: 'mid.photo',
                    message: '',
                    from: { id: 'contact_psid_1', name: 'Photo Contact' },
                    created_time: '2026-10-04T10:00:00Z'
                }]
            }
        });

        const response = await POST(createWebhookRequest({
            object: 'page',
            entry: [{
                id: 'fb_page_1',
                messaging: [{
                    sender: { id: 'contact_psid_1' },
                    recipient: { id: 'fb_page_1' },
                    timestamp: 1791108000000,
                    message: {
                        mid: 'mid.photo',
                        attachments: [{
                            type: 'image',
                            payload: { url: 'https://cdn.example.test/receipt.jpg' }
                        }]
                    }
                }]
            }]
        }));

        expect(response.status).toBe(200);
        expect(supabase.welcomeSelect).not.toHaveBeenCalled();
        expect(mocks.analyzeInboundCustomerImages).toHaveBeenCalledWith({
            imageUrls: ['https://cdn.example.test/receipt.jpg'],
            caption: ''
        });
        expect(mocks.generateChatbotResponse).toHaveBeenCalledWith(expect.objectContaining({
            inboundMessage: expect.stringContaining('A payment receipt showing PHP 150.')
        }));
        expect(mocks.sendMessage).toHaveBeenCalledWith(
            'fb_page_1',
            'page_access_token_1',
            'contact_psid_1',
            'Thanks, I can see the PHP 150 receipt.',
            'RESPONSE',
            undefined,
            undefined,
            undefined,
            undefined
        );
    });

    it('keeps an automatically qualified contact stopped after a new photo', async () => {
        const supabase = createPhotoChatbotSupabaseMock({
            pipelineStage: 'qualified', pipelineSource: 'chatbot', stopReason: 'details_collected'
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createCustomerPhotoRequest());
        expect(response.status).toBe(200);
        expect(mocks.analyzeInboundCustomerImages).not.toHaveBeenCalled();
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('uses the raised per-contact target for a resumed intake reply', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ activeState: true, detailTarget: 6 });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        await POST(createCustomerPhotoRequest('My video deadline is Friday'));
        expect(mocks.generateChatbotResponse).toHaveBeenCalledWith(expect.objectContaining({ detailTargetCount: 6 }));
    });

    it.each([
        [false, false, false], [false, true, false], [true, false, false], [true, true, true]
    ])('commercial form complete=%s request=%s stops only when both are true (%s)', async (formComplete, hasRequest, stops) => {
        const details = { 'Business Name': 'CJ Bakery', 'Page / Social Media Link': 'https://example.com/bakery', 'Business Location': 'Manila', 'Goal ng video': 'Promote bread', 'Preferred Video Length': '24 seconds', 'Preferred Style': 'Cinematic', 'Portrait or Landscape?': 'Portrait', ...(formComplete ? { 'Contact Number': '09171234567' } : {}) };
        const supabase = createPhotoChatbotSupabaseMock({ commercialVideo: true });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.generateChatbotResponse.mockResolvedValueOnce({
            reply: 'Salamat po.', messages: ['Salamat po.'], knowledge: [], collected_details: details,
            missing_details: formComplete ? [] : ['Contact Number'], details_complete: formComplete,
            has_clear_request: hasRequest, request_type: hasRequest ? 'free_concept' : null,
            request_evidence: hasRequest ? 'Free concept please' : null
        });
        const response = await POST(createCustomerPhotoRequest('Details po'));
        expect(response.status).toBe(200);
        expect(supabase.chatbotConfig.stop_when_details_collected).toBe(false);
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
        expect(supabase.contactStateUpsert).toHaveBeenLastCalledWith(expect.objectContaining({
            status: stops ? 'stopped' : 'active', stop_reason: stops ? 'details_collected' : null,
            has_clear_request: hasRequest, collected_details: details,
            ...(stops ? { pause_kind: 'ready_for_team' } : {})
        }), expect.anything());
    });

    it('sends a complete, requested brief directly to the remote script queue without a second model call', async ()=>{
        vi.stubEnv('VEO_PRODUCTION_PAGE_IDS','page_row_1');
        try {
            const db=createPhotoChatbotSupabaseMock({commercialVideo:true,activeState:true,savedRequest:true,knownContact:true,
                collectedDetails:{'Business Name':'Shop','Page / Social Media Link':'https://example.com','Business Location':'Cebu',
                    'Goal ng video':'Promote bread','Preferred Video Length':'24 seconds','Preferred Style':'Cinematic',
                    'Portrait or Landscape?':'Portrait','Contact Number':'09171234567'}});
            mocks.getSupabaseAdmin.mockReturnValue(db);
            expect((await replayMessage(Date.now()-5000,'Please create a free script')).status).toBe(200);
            expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
            expect(db.contactStateUpsert).toHaveBeenCalledWith(expect.objectContaining({
                studio_review:expect.objectContaining({phase:'queued',version:1}),status:'active'
            }),expect.anything());
        } finally {vi.unstubAllEnvs();}
    });

    it('queues an automatic draft instead of sending the old handoff on enabled pages', async () => {
        vi.stubEnv('VEO_STUDIO_PAGE_IDS', 'page_row_1');
        try {
            const details = { 'Business Name': 'Bakery', 'Page / Social Media Link': 'https://example.com', 'Business Location': 'Manila',
                'Goal ng video': 'Promote bread', 'Preferred Video Length': '24 seconds', 'Preferred Style': 'Cinematic',
                'Portrait or Landscape?': 'Portrait', 'Contact Number': '09171234567' };
            const db = createPhotoChatbotSupabaseMock({ commercialVideo: true, activeState: true });
            mocks.getSupabaseAdmin.mockReturnValue(db);
            mocks.generateChatbotResponse.mockResolvedValueOnce({ messages: ['Ipapasa sa team'], knowledge: [],
                collected_details: details, missing_details: [], details_complete: true, has_clear_request: true, request_type: 'free_script' });
            expect((await replayMessage(Date.now() - 5000, 'Free script please')).status).toBe(200);
            expect(db.contactStateUpsert).toHaveBeenCalledWith(expect.objectContaining({
                studio_review: expect.objectContaining({ phase: 'queued', version: 1 }), status: 'active'
            }), expect.anything());
            expect(mocks.sendMessage.mock.calls[0][3]).toContain('draft');
            expect(db.followUpJobsUpsert).not.toHaveBeenCalled();
        } finally { vi.unstubAllEnvs(); }
    });

    it.each([['APPROVE V1', 'approved'], ['Revise the ending', 'queued'], ['Okay', 'review']])(
        'routes %s during script review without calling the sales model', async (text, phase) => {
            const db = createPhotoChatbotSupabaseMock({ commercialVideo: true, activeState: true, savedRequest: true,
                studioReview: { id: 'draft', epoch: 0, policy: 1, version: 1, phase: 'review', request: 'request',
                    anchor: new Date(Date.now() - 30000).toISOString(), deliveredAt: new Date(Date.now() - 15000).toISOString(),
                    script: 'Sample copy', messageId: 'sent' } });
            mocks.getSupabaseAdmin.mockReturnValue(db);
            expect((await replayMessage(Date.now() - 5000, text)).status).toBe(200);
            expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
            expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
            if (phase !== 'review') expect(db.contactStateUpsert).toHaveBeenCalledWith(expect.objectContaining({
                studio_review: expect.objectContaining({ phase, version: phase === 'queued' ? 2 : 1 })
            }), expect.anything());
            expect(db.contactStateUpsert).toHaveBeenLastCalledWith(expect.objectContaining(phase === 'approved'
                ? { status: 'stopped', pause_kind: 'ready_for_team' } : { status: 'active' }), expect.anything());
        });

    it('keeps a payment failure retryable and reports only the category to the worker', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock());
        mocks.generateChatbotResponse.mockRejectedValueOnce(Object.assign(new Error('private'), {name:'OpenRouterPaymentRequired'}));
        const result = await replayMessage(Date.now() - 5000);
        expect(result.status).toBe(500);
        expect(result.headers.get('x-veo-failure-stage')).toBe('reply_credits');
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('saves a partial labelled form and leaves collection active even when AI generation fails', async () => {
        const supabase=createPhotoChatbotSupabaseMock({commercialVideo:true,activeState:true});
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.generateChatbotResponse.mockRejectedValueOnce(new Error('Provider unavailable'));
        await POST(createCustomerPhotoRequest('Business Name: Partial Bakery\nLocation: Manila\nContact Number:'));
        expect(supabase.contactStateUpsert).toHaveBeenCalledWith(expect.objectContaining({status:'active',stop_reason:null,
            collected_details:expect.objectContaining({'Business Name':'Partial Bakery','Business Location':'Manila'}),
            missing_details:expect.arrayContaining(['Contact Number'])}),expect.anything());
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });
    it('passes saved commercial request evidence into generation and preserves it when collecting missing details', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ commercialVideo: true, activeState: true,
            savedRequest: true, savedRequestType: 'free_script', savedRequestEvidence: 'Free script please', automationEpoch: 3,
            collectedDetails: { 'Business Name': 'CJ Bakery' } });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.generateChatbotResponse.mockResolvedValueOnce({ reply: 'Ano pong location?', messages: ['Ano pong location?'], knowledge: [],
            collected_details: { 'Business Name': 'CJ Bakery' }, missing_details: ['Business Location', 'Goal ng video', 'Contact Number'], details_complete: false,
            has_clear_request: true, request_type: 'free_script', request_evidence: 'Free script please' });
        await POST(createCustomerPhotoRequest('CJ Bakery po'));
        expect(mocks.generateChatbotResponse).toHaveBeenCalledWith(expect.objectContaining({
            hasClearRequest: true, requestType: 'free_script', requestEvidence: 'Free script please',
            collectedDetails: { 'Business Name': 'CJ Bakery' }
        }));
        expect(supabase.contactStateUpsert).toHaveBeenLastCalledWith(expect.objectContaining({
            status: 'active', stop_reason: null, has_clear_request: true, request_type: 'free_script'
        }), expect.anything());
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('saves late customer answers after handoff without replying or restarting the bot', async () => {
        const supabase = createPhotoChatbotSupabaseMock({
            pipelineStage: 'qualified', pipelineSource: 'messenger', stopReason: 'qualified',
            detailsToCollect: ['Deadline']
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.extractChatbotContactDetails.mockResolvedValue({ collected_details: { Deadline: 'Friday' }, missing_details: [] });
        await POST(createCustomerPhotoRequest('Friday please'));
        expect(mocks.extractChatbotContactDetails).toHaveBeenCalledWith(expect.objectContaining({ inboundMessage: 'Friday please' }));
        expect(mocks.sendMessage).not.toHaveBeenCalled();
        expect(supabase.contactStateUpsert).toHaveBeenLastCalledWith(expect.objectContaining({
            status: 'stopped', stop_reason: 'qualified', collected_details: { address: 'Saved address', Deadline: 'Friday' }
        }), expect.anything());
    });

    it('retains verified details even when Messenger rejects reply delivery', async () => {
        const supabase = createPhotoChatbotSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.generateChatbotResponse.mockResolvedValue({
            reply: 'Friday works', messages: ['Friday works'], knowledge: [],
            collected_details: { Deadline: 'Friday' }, missing_details: [], details_complete: false
        });
        mocks.sendMessage.mockRejectedValue(new Error('Messenger unavailable'));
        await POST(createCustomerPhotoRequest('Friday please'));
        expect(supabase.contactStateUpsert).toHaveBeenCalledWith(expect.objectContaining({ collected_details: { Deadline: 'Friday' } }), expect.anything());
    });

    it('cancels delivery when the contact is handed off during generation', async () => {
        const options = { pipelineSource: 'chatbot', deliveryStage: 'engaged' };
        const supabase = createPhotoChatbotSupabaseMock(options);
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.generateChatbotResponse.mockImplementationOnce(async () => {
            options.pipelineSource = 'manual';
            options.deliveryStage = 'qualified';
            return { messages: ['Reply'], collected_details: {}, missing_details: [], details_complete: false };
        });
        await POST(createCustomerPhotoRequest());
        expect(mocks.generateChatbotResponse).toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('answers an inquiry button and uses its title as the customer message', async () => {
        const supabase = createPhotoChatbotSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' }, timestamp: Date.now(),
            postback: { title: 'How much is a video?', payload: 'PRICE_INQUIRY' }
        }] }] }));
        expect(response.status).toBe(200);
        expect(mocks.generateChatbotResponse).toHaveBeenCalledWith(expect.objectContaining({ inboundMessage: 'How much is a video?' }));
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
        expect(supabase.welcomeSelect).not.toHaveBeenCalled();
    });

    it.each([
        [{ postback: { title: 'Fill out form', payload: 'VEO:FORM:2' } }, 'Pakisend ng fill-up form.'],
        [{ message: { mid: 'duration-click', text: '1 min', quick_reply: { payload: 'VEO:DURATION:60' } } }, '60 seconds']
    ])('routes an intake button through ordinary generation and delivery guards: %j', async (event, inboundMessage) => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock({ commercialVideo: true }));
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' }, timestamp: Date.now(), ...event
        }] }] }));
        expect(response.status).toBe(200);
        expect(mocks.generateChatbotResponse).toHaveBeenCalledWith(expect.objectContaining({ inboundMessage }));
        expect(mocks.sendMessage).toHaveBeenCalled();
    });

    it('does not generate an intake reply when an order exists behind a stale open lead stage', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock({ pipelineStage: 'engaged', pipelineSource: 'chatbot', commercialVideo: true }));
        mocks.salesStop.mockResolvedValue('order_created');
        expect((await POST(createWebhookRequest())).status).toBe(200);
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();expect(mocks.sendMessage).not.toHaveBeenCalled();
    });
    it.each(['qualified', 'converted', 'not_qualified', 'order_created', 'opted_out'])(
        'blocks text, photos and buttons for %s regardless of who set the stage', async stage => {
            for (const source of ['chatbot', 'manual', 'messenger']) {
                mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock({ pipelineStage: stage, pipelineSource: source }));
                expect((await POST(createWebhookRequest())).status).toBe(200);
                expect((await POST(createCustomerPhotoRequest())).status).toBe(200);
                expect((await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
                    sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' }, timestamp: Date.now(),
                    postback: { title: 'Samples please', payload: 'SAMPLES' }
                }] }] }))).status).toBe(200);
            }
            expect(mocks.analyzeInboundCustomerImages).not.toHaveBeenCalled();
            expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
            expect(mocks.sendMessage).not.toHaveBeenCalled();
        }
    );

    it('requests a safe retry when Messenger returns no conversation for a stop audit', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock());
        mocks.getConversationForPsid.mockResolvedValue(null);
        expect((await POST(createWebhookRequest())).status).toBe(500);
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('answers a first text inquiry instead of consuming it with a welcome', async () => {
        const supabase = createPhotoChatbotSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(200);
        expect(mocks.generateChatbotResponse).toHaveBeenCalledWith(expect.objectContaining({ inboundMessage: 'hello there' }));
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
        expect(supabase.welcomeSelect).not.toHaveBeenCalled();
    });

    it('enrolls a new inquiry using its actual inbound timestamp and delivered initial answer', async () => {
        const supabase = createPhotoChatbotSupabaseMock();
        Object.assign(supabase.chatbotConfig, { follow_up_enabled: true, follow_up_first_day_mode: 'adaptive' });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const timestamp = Date.now();
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' }, timestamp,
            message: { mid: 'new-timing-inquiry', text: 'How much for a video?' }
        }] }] }));
        expect(response.status).toBe(200);
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
        expect(supabase.followUpJobsUpsert).toHaveBeenCalledTimes(1);
        const jobs = supabase.followUpJobsUpsert.mock.calls[0][0];
        expect(jobs.length).toBeGreaterThan(0);
        expect(jobs.every((job: any) => job.purpose === 'first_day_adaptive' &&
            Date.parse(job.anchor_inbound_at) === timestamp &&
            Date.parse(job.due_at) >= timestamp + 45 * 60000 &&
            Date.parse(job.due_at) >= Date.parse(job.timing_context.initial_reply_end) + 30 * 60000)).toBe(true);
    });

    it('does not restart first-day reminders when an existing client returns', async () => {
        const timestamp = Date.now();
        const supabase = createPhotoChatbotSupabaseMock({ knownContact: true,
            firstInteractionAt: new Date(timestamp - 60 * 60000).toISOString() });
        Object.assign(supabase.chatbotConfig, { follow_up_enabled: true, follow_up_first_day_mode: 'adaptive' });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' }, timestamp,
            message: { mid: 'returning-timing-inquiry', text: 'My business is a bakery' }
        }] }] }));
        expect(response.status).toBe(200);
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
        expect(supabase.followUpJobsUpsert).not.toHaveBeenCalled();
    });

    it('cancels only older follow-up sequences when the same inbound webhook is replayed', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ stopReason: 'manual' });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createCustomerPhotoRequest());
        const replay = await POST(createCustomerPhotoRequest());
        expect(response.status).toBe(200);
        expect(replay.status).toBe(200);
        expect(supabase.followUpCancelLt).toHaveBeenCalledTimes(2);
        expect(supabase.followUpCancelLt).toHaveBeenCalledWith('anchor_inbound_at', new Date(1791108000000).toISOString());
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('records a credit failure without sending the fallback or marking the inquiry answered', async () => {
        const supabase = createPhotoChatbotSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.generateChatbotResponse.mockRejectedValueOnce(new Error('Insufficient credits'));
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(500);
        expect(mocks.sendMessage).not.toHaveBeenCalled();
        expect(mocks.sendMessengerMediaAttachment).not.toHaveBeenCalled();
        expect(supabase.replyEventUpdate).toHaveBeenCalledWith(expect.objectContaining({
            status: 'failed', outbound_message_id: null, error_message: 'Insufficient credits'
        }));
        expect(supabase.contactStateUpsert).not.toHaveBeenCalled();
    });

    it('uses an earlier price quote from the second history page for a repeat inquiry', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock());
        const next = 'https://graph.facebook.com/v21.0/thread/messages?after=older';
        const quote = { id: 'quote', message: 'The 24-second video is PHP899.', from: { id: 'fb_page_1', name: 'Page' }, created_time: '2026-10-08T09:00:00Z' };
        const current = { id: 'current', message: 'magkano na nga po', from: { id: 'contact_psid_1', name: 'Customer' }, created_time: '2026-10-08T10:00:00Z' };
        mocks.getConversationForPsid.mockResolvedValue({ messages: { data: [current], paging: { next } } });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [quote] }) }));
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(200);
        expect(mocks.generateChatbotResponse).toHaveBeenCalledWith(expect.objectContaining({ history: [current, quote] }));
    });

    it('cancels a reply when Messenger sets the stage during AI generation', async () => {
        const supabase = createPhotoChatbotSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.generateChatbotResponse.mockImplementationOnce(async () => {
            mocks.getConversationForPsid.mockResolvedValue({ messages: { data: [{
                id: 'stage-new', message: 'Lead stage set to Qualified', from: { id: 'fb_page_1' }
            }] } });
            return { messages: ['A reply'], collected_details: {}, missing_details: [], details_complete: false };
        });
        const response = await POST(createCustomerPhotoRequest());
        expect(response.status).toBe(200);
        expect(mocks.sendMessage).not.toHaveBeenCalled();
        expect(supabase.contactStateUpsert).toHaveBeenCalledWith(expect.objectContaining({ status: 'stopped', stop_reason: 'qualified' }), expect.anything());
    });

    it('attributes a shared-library Drive card to the sending Page', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ knowledgeSource: 'shared-library-page' });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.generateChatbotResponse.mockResolvedValueOnce({ messages: ['Here is a sample'], collected_details: {},
            missing_details: [], details_complete: false, drive_file_document_ids: ['drive-doc'] });
        mocks.getReadyChatbotDriveFilesForDocuments.mockResolvedValueOnce([{
            name: 'Sample', media_type: 'image', web_view_url: 'https://drive.google.com/sample', drive_file_id: 'drive-file'
        }]);
        mocks.sendMessengerGenericCarousel.mockResolvedValueOnce({ message_id: 'drive-card' });
        const response = await POST(createCustomerPhotoRequest());
        expect(response.status).toBe(200);
        expect(mocks.getReadyChatbotDriveFilesForDocuments).toHaveBeenCalledWith({
            pageId: 'shared-library-page', documentIds: ['drive-doc']
        });
        expect(supabase.outboundEventsUpsert).toHaveBeenCalledWith(expect.objectContaining({
            message_id: 'drive-card', page_id: 'page_row_1', contact_id: 'contact_row_1'
        }), expect.anything());
    });

    it('delivers a commercial sample card before its follow-up question', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock({ commercialVideo: true }));
        mocks.generateChatbotResponse.mockResolvedValueOnce({
            messages: ['CJ, ito ang existing bakery sample namin.', 'Ilang seconds ang gusto mo para sa video?'],
            collected_details: {}, missing_details: [], details_complete: false, drive_file_document_ids: ['drive-doc']
        });
        mocks.getReadyChatbotDriveFilesForDocuments.mockResolvedValueOnce([{
            name: 'Bakery sample', media_type: 'video', web_view_url: 'https://drive.google.com/sample', drive_file_id: 'drive-file'
        }]);
        mocks.sendMessengerGenericCarousel.mockResolvedValueOnce({ message_id: 'sample-card' });
        expect((await POST(createCustomerPhotoRequest())).status).toBe(200);
        expect(mocks.sendMessage).toHaveBeenCalledTimes(2);
        const textOrder = mocks.sendMessage.mock.invocationCallOrder;
        const cardOrder = mocks.sendMessengerGenericCarousel.mock.invocationCallOrder[0];
        expect(textOrder[0]).toBeLessThan(cardOrder);
        expect(textOrder[1]).toBeGreaterThan(cardOrder);
        expect(mocks.sendMessage.mock.calls[1][3]).toMatch(/\?$/);
    });

    it('stops remaining reply bubbles when Messenger sets the stage after the first bubble', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock());
        mocks.generateChatbotResponse.mockResolvedValueOnce({ messages: ['What business is the video for?', 'The complete form', 'Free concept or free script'], collected_details: {}, missing_details: [], details_complete: false });
        mocks.sendMessage.mockImplementationOnce(async () => {
            mocks.getConversationForPsid.mockResolvedValue({ messages: { data: [{ message: 'Lead stage set to Converted', from: { id: 'fb_page_1' } }] } });
            return { message_id: 'first-sent' };
        });
        const response = await POST(createCustomerPhotoRequest());
        expect(response.status).toBe(200);
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('delivers the conversational question, intact form, and free offer in order', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock());
        const messages = ['What business is the video for?', '1. Business Name:\n2. Business Location:\n3. Goal ng video:\n4. Contact Number:', 'Free concept or free script po.'];
        mocks.generateChatbotResponse.mockResolvedValueOnce({ messages, collected_details: {}, missing_details: [], details_complete: false });
        expect((await POST(createCustomerPhotoRequest())).status).toBe(200);
        expect(mocks.sendMessage.mock.calls.map(call => call[3])).toEqual(messages);
    });

    it('replies after an explicit reset even when Messenger returns the old Not qualified notice', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ activeState: true, historyResetAt: '2026-10-17T07:14:46Z' });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getConversationForPsid.mockResolvedValue({ messages: { data: [{
            id: 'old-disqualification', message: 'Lead stage set to Not qualified', from: { id: 'fb_page_1' },
            created_time: '2025-09-15T19:37:44Z'
        }] } });
        mocks.generateChatbotResponse.mockResolvedValueOnce({ messages: ['Which business is this for?'], collected_details: {}, missing_details: [], details_complete: false });
        expect((await POST(createCustomerPhotoRequest())).status).toBe(200);
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
        expect(supabase.contactStateUpsert).not.toHaveBeenCalledWith(expect.objectContaining({ stop_reason: 'not_qualified' }), expect.anything());
    });

    it.each([['2025-09-15T19:37:44Z', false], ['2026-10-17T07:15:00Z', true]])(
        'handles a stage echo dated %s after an explicit reset', async (at, shouldStop) => {
            const supabase = createPhotoChatbotSupabaseMock({ activeState: true, historyResetAt: '2026-10-17T07:14:46Z' });
            mocks.getSupabaseAdmin.mockReturnValue(supabase);
            const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
                sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' }, timestamp: Date.parse(String(at)),
                message: { mid: 'stage-echo', text: 'Lead stage set to Not qualified', is_echo: true }
            }] }] }));
            expect(response.status).toBe(200);
            expect(supabase.contactStateUpsert.mock.calls.some(call => call[0].stop_reason === 'not_qualified')).toBe(shouldStop);
            expect(mocks.sendMessage).not.toHaveBeenCalled();
        });

    it('honors a new human stage echo in seconds after a bot reset', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ activeState: true, historyResetAt: '2026-10-17T07:14:46Z' });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const at = '2026-10-17T07:15:00.000Z';
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' }, timestamp: Date.parse(at) / 1000,
            message: { mid: 'seconds-stage-echo', text: 'Lead stage set to Not qualified', is_echo: true }
        }] }] }));
        expect(response.status).toBe(200);
        const saved = supabase.contactStateUpsert.mock.calls.find(call => call[0].stop_reason === 'not_qualified');
        expect(saved?.[0].last_human_activity_at).toBe(at);
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });
    it('cancels delivery if a saved stage changes while the last Messenger read is in flight', async () => {
        const options = { deliveryStage: 'engaged', pipelineSource: 'chatbot' };
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock(options));
        mocks.generateChatbotResponse.mockImplementationOnce(async () => {
            mocks.getConversationForPsid.mockImplementationOnce(async () => {
                options.deliveryStage = 'qualified';
                options.pipelineSource = 'manual';
                return null;
            });
            return { messages: ['Reply'], collected_details: {}, missing_details: [], details_complete: false };
        });
        const response = await POST(createCustomerPhotoRequest());
        expect(response.status).toBe(200);
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it.each(['Qualified', 'Not Qualified', 'Converted', 'Order Created', 'Contacted', 'Intake', 'Custom Stage'])('saves an immediate stop for a %s stage echo', async stage => {
        const supabase = createPhotoChatbotSupabaseMock({ knownContact: true });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' }, timestamp: Date.now(),
            message: { mid: 'stage-event', text: `Lead stage set to ${stage}`, is_echo: true }
        }] }] }));
        expect(response.status).toBe(200);
        const reason = ['Contacted', 'Intake', 'Custom Stage'].includes(stage) ? 'manual' : stage.toLowerCase().replace(/ /g, '_');
        expect(supabase.contactStateUpsert).toHaveBeenCalledWith(expect.objectContaining({ status: 'stopped', stop_reason: reason }), expect.anything());
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
        expect(mocks.syncMessengerStageHistory).toHaveBeenCalledWith(supabase, expect.objectContaining({
            facebookPageId: 'fb_page_1',
            messages: [expect.objectContaining({ id: 'stage-event', message: `Lead stage set to ${stage}`, from: { id: 'fb_page_1' } })]
        }));
    });

    it.each(['Contacted', 'Intake', 'Custom Stage'])('stops for a %s event read from Messenger history', async stage => {
        const supabase = createPhotoChatbotSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getConversationForPsid.mockResolvedValue({ messages: { data: [{
            id: 'human-stage', message: `Lead stage set to ${stage}`, from: { id: 'fb_page_1' }
        }] } });
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(200);
        expect(supabase.contactStateUpsert).toHaveBeenCalledWith(expect.objectContaining({ status: 'stopped', stop_reason: 'manual' }), expect.anything());
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it.each([
        { mid: 'staff-text', text: 'I will handle this order.', is_echo: true },
        { mid: 'staff-photo', attachments: [{ type: 'image', payload: { url: 'https://example.test/photo.jpg' } }], is_echo: true }
    ])('stops the chatbot for a staff message echo without a stage notification: $mid', async message => {
        const supabase = createPhotoChatbotSupabaseMock({ knownContact: true });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' }, timestamp: Date.now(), message
        }] }] }));
        expect(response.status).toBe(200);
        expect(supabase.contactStateUpsert).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'stopped', stop_reason: 'manual' }), expect.anything());
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('does not treat Meta automatic spam notices as a staff handoff', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ knownContact: true });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' },
            message: { mid: 'spam-notice', text: 'This message was automatically moved to spam.', is_echo: true }
        }] }] }));
        expect(response.status).toBe(200);
        expect(supabase.contactStateUpsert).not.toHaveBeenCalled();
    });

    it('starts a first intake despite staff messages from before the new inquiry', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ knownContact: true });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getConversationForPsid.mockResolvedValue({ messages: { data: [{
            id: 'old-staff-history', message: 'I will handle this.', from: { id: 'fb_page_1' },
            created_time: '2026-01-01T00:00:00Z', tags: { data: [{ name: 'source:mobile' }] }
        }] } });
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' }, timestamp: Date.now(),
            message: { mid: 'new-inquiry', text: 'What packages are available?' }
        }] }] }));
        expect(response.status).toBe(200);
        expect(mocks.generateChatbotResponse).toHaveBeenCalled();
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
        expect(supabase.contactStateUpsert).not.toHaveBeenCalledWith(expect.objectContaining({ stop_reason: 'manual' }), expect.anything());
    });

    it('records a takeover without a terminal lead stage in the interruption audit', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ knownContact: true, activeState: true, detailsToCollect: ['Name', 'Budget'] });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' },
            message: { mid: 'takeover-event', text: 'You took over this chat from your AI agent.', is_echo: true }
        }] }] }));
        expect(response.status).toBe(200);
        const query = supabase.from.mock.results.find((result, index) =>
            supabase.from.mock.calls[index][0] === 'chatbot_interruption_events')?.value;
        expect(query?.upsert).toHaveBeenCalledWith(expect.objectContaining({
            interruption_type: 'manual_message', lead_stage: null, message_id: 'takeover-event'
        }), { onConflict: 'message_id' });
    });

    it('replays an old API echo without outreach and still checks stops and payment evidence', async () => {
        const rpc = vi.fn().mockResolvedValue({error:null});
        const supabase = {...createPhotoChatbotSupabaseMock({knownContact:true}),rpc};
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const {veoEventReplay}=await import('@/lib/veo-event-context');
        const timestamp=Date.now()-10*86400000;
        const response=await veoEventReplay.run(true,()=>POST(createWebhookRequest({object:'page',entry:[{id:'fb_page_1',messaging:[{
            sender:{id:'fb_page_1'},recipient:{id:'contact_psid_1'},timestamp,
            message:{mid:'m_YWJj',text:'Hello',is_echo:true,app_id:5678}
        }]}]})));
        expect(response.status).toBe(200);
        expect(mocks.stopWorkflowAutomationsFromPageMessage).toHaveBeenCalledOnce();
        expect(rpc).toHaveBeenCalledWith('mark_conversion_source_dirty',expect.objectContaining({p_at:new Date(timestamp).toISOString()}));
        expect(supabase.contactStateUpsert).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
    });

    it('does not stop the chatbot for an API message echo arriving before attribution is saved', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ knownContact: true });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' }, timestamp: Date.now(),
            message: { mid: 'bot-echo', text: 'How can we help?', is_echo: true, app_id: '123456789' }
        }] }] }));
        expect(response.status).toBe(200);
        expect(supabase.contactStateUpsert).not.toHaveBeenCalled();
    });

    it.each(['chatbot', 'campaign', 'automation', 'welcome'])(
        'ignores an attributed %s echo even when Meta omits app_id', async outboundSource => {
            const supabase = createPhotoChatbotSupabaseMock({ knownContact: true, outboundSource });
            mocks.getSupabaseAdmin.mockReturnValue(supabase);
            const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
                sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' }, timestamp: Date.now(),
                message: { mid: 'known-echo', text: 'Hello', is_echo: true }
            }] }] }));
            expect(response.status).toBe(200);
            expect(supabase.contactStateUpsert).not.toHaveBeenCalled();
        }
    );

    it('requests retry when echo attribution cannot be read', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ knownContact: true, attributionError: 'Database unavailable' });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' },
            message: { mid: 'staff-echo', text: 'I will help.', is_echo: true }
        }] }] }));
        expect(response.status).toBe(500);
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('blocks the same-batch inquiry when saving its staff handoff fails', async () => {
        const supabase = createPhotoChatbotSupabaseMock({ knownContact: true, attributionError: 'Database unavailable' });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [
            { sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' }, timestamp: Date.now(),
                message: { mid: 'customer-inquiry', text: 'Can I order?' } },
            { sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' }, timestamp: Date.now(),
                message: { mid: 'staff-handoff', text: 'We will handle it.', is_echo: true } }
        ] }] }));
        expect(response.status).toBe(500);
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('persists a staff handoff before the contact has ever messaged the bot', async () => {
        const supabase = createPhotoChatbotSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' },
            message: { mid: 'new-staff-echo', text: 'I will help.', is_echo: true }
        }] }] }));
        expect(response.status).toBe(200);
        expect(supabase.contactStateUpsert).toHaveBeenCalledWith(
            expect.objectContaining({ contact_id: 'contact_row_1', status: 'stopped', stop_reason: 'manual' }), expect.anything());
    });

    it('processes a staff handoff first when the same batch lists the customer inquiry before it', async () => {
        const options = { knownContact: true, stopReason: '' };
        const supabase = createPhotoChatbotSupabaseMock(options);
        supabase.contactStateUpsert.mockImplementation(async (payload) => {
            options.stopReason = payload.stop_reason;
            return { error: null };
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [
            { sender: { id: 'contact_psid_1' }, recipient: { id: 'fb_page_1' }, timestamp: Date.now(),
                message: { mid: 'customer-inquiry', text: 'Can I order?' } },
            { sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' }, timestamp: Date.now(),
                message: { mid: 'staff-handoff', text: 'We will handle it.', is_echo: true } }
        ] }] }));
        expect(response.status).toBe(200);
        expect(options.stopReason).toBe('manual');
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('blocks a new inquiry when a staff mobile reply is visible but no lead-stage text is returned', async () => {
        const supabase = createPhotoChatbotSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getConversationForPsid.mockResolvedValue({ messages: { data: [{
            id: 'staff-history', message: 'We will handle your order.', from: { id: 'fb_page_1' },
            tags: { data: [{ name: 'source:mobile' }] }
        }] } });
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(200);
        expect(supabase.contactStateUpsert).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'stopped', stop_reason: 'manual' }), expect.anything());
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it.each(['new', 'engaged', 'collecting_details'])('blocks normal and photo replies for a manually selected %s stage', async stage => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock({ pipelineStage: stage, pipelineSource: 'manual' }));
        expect((await POST(createWebhookRequest())).status).toBe(200);
        expect((await POST(createCustomerPhotoRequest())).status).toBe(200);
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.analyzeInboundCustomerImages).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it.each([
        ['manual qualification', 'qualified', 'manual', 'details_collected', undefined],
        ['Messenger qualification', 'qualified', 'messenger', 'details_collected', undefined],
        ['manual handoff', 'engaged', 'chatbot', 'manual', undefined],
        ['opt-out', 'engaged', 'chatbot', 'opt_out', undefined],
        ['refusal', 'engaged', 'chatbot', 'refusal', undefined],
        ['order created', 'order_created', 'chatbot', 'details_collected', undefined],
        ['new opt-out caption', 'qualified', 'chatbot', 'details_collected', 'do not message me']
    ])('keeps the photo reply blocked for %s', async (_label, pipelineStage, pipelineSource, stopReason, caption) => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock({
            pipelineStage, pipelineSource, stopReason
        }));
        const response = await POST(createCustomerPhotoRequest(caption));
        expect(response.status).toBe(200);
        expect(mocks.analyzeInboundCustomerImages).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('keeps photo failure context alongside a caption and still replies', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock());
        mocks.analyzeInboundCustomerImages.mockRejectedValueOnce(new Error('Unreadable image'));
        const response = await POST(createCustomerPhotoRequest('Paid na po'));
        expect(response.status).toBe(200);
        expect(mocks.generateChatbotResponse).toHaveBeenCalledWith(expect.objectContaining({
            inboundMessage: expect.stringContaining('Customer message: Paid na po')
        }));
        expect(mocks.generateChatbotResponse).toHaveBeenCalledWith(expect.objectContaining({
            inboundMessage: expect.stringContaining('Do not claim to have seen their contents')
        }));
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('keeps ordinary text stopped after automatic intake completion', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock({
            pipelineStage: 'qualified', pipelineSource: 'chatbot', stopReason: 'details_collected'
        }));
        mocks.getConversationForPsid.mockResolvedValue({ messages: { data: [{
            id: 'mid.prior', message: 'Your details are saved.', from: { id: 'fb_page_1' }
        }] } });
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(200);
        expect(mocks.generateChatbotResponse).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('blocks photos when the live Messenger conversation indicates qualification', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock({
            pipelineStage: 'qualified', pipelineSource: 'chatbot', stopReason: 'details_collected'
        }));
        mocks.getConversationForPsid.mockResolvedValue({ messages: { data: [{
            id: 'mid.stage', message: 'Lead stage set to Qualified',
            from: { id: 'fb_page_1' }, created_time: '2026-10-04T10:00:00Z'
        }] } });
        const response = await POST(createCustomerPhotoRequest());
        expect(response.status).toBe(200);
        expect(mocks.analyzeInboundCustomerImages).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('requests webhook retry without replying when the conversation audit fails', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createPhotoChatbotSupabaseMock({
            pipelineStage: 'qualified', pipelineSource: 'chatbot', stopReason: 'details_collected'
        }));
        mocks.getConversationForPsid.mockRejectedValue(new Error('Conversation unavailable'));
        const response = await POST(createCustomerPhotoRequest());
        expect(response.status).toBe(500);
        expect(mocks.analyzeInboundCustomerImages).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it.each(['Not Qualified', 'Converted'])('blocks a welcome when %s appears after the initial history read', async stage => {
        const supabase = createSupabaseMock({ welcomeConfig: { enabled: true, message_text: 'Welcome!', buttons: [] } });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({ id: 'contact_psid_1', name: 'Jane Contact' });
        mocks.getConversationForPsid.mockResolvedValueOnce({ messages: { data: [] } })
            .mockResolvedValue({ messages: { data: [{ id: 'stage-event',
                message: `Lead stage set to ${stage}`, from: { id: 'fb_page_1' } }] } });
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(200);
        expect(mocks.sendMessage).not.toHaveBeenCalled();
        expect(supabase.stopWrites).toContainEqual(expect.objectContaining({
            status: 'stopped', stop_reason: stage === 'Converted' ? 'converted' : 'not_qualified'
        }));
    });

    it.each(['not_qualified', 'converted'])('blocks a welcome when the saved stage changes to %s', async stage => {
        const supabase = createSupabaseMock({ deliveryStage: stage,
            welcomeConfig: { enabled: true, message_text: 'Welcome!', buttons: [] } });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({ id: 'contact_psid_1', name: 'Jane Contact' });
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(200);
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('sends welcome as RESPONSE with mapped buttons when welcome config has buttons', async () => {
        const supabase = createSupabaseMock({
            welcomeConfig: {
                enabled: true,
                message_text: 'Hi {first_name} handa ka na bang palakasin sales mo this month?',
                buttons: [
                    { type: 'URL', text: 'CLICK HERE!', url: 'https://meet.google.com/peh-jivc-tgx' },
                    { type: 'QUICK_REPLY', text: 'Talk to sales', payload: '' }
                ]
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Jane Contact',
            profile_pic: 'https://example.com/jane.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

        const sendArgs = mocks.sendMessage.mock.calls[0];
        expect(sendArgs[0]).toBe('fb_page_1');
        expect(sendArgs[1]).toBe('page_access_token_1');
        expect(sendArgs[2]).toBe('contact_psid_1');
        expect(sendArgs[4]).toBe('RESPONSE');
        expect(sendArgs[8]).toEqual([
            { type: 'URL', text: 'CLICK HERE!', url: 'https://meet.google.com/peh-jivc-tgx' },
            { type: 'POSTBACK', text: 'Talk to sales', payload: 'Talk to sales' }
        ]);
    });

    it('sends text-only welcome as RESPONSE for a new contact', async () => {
        const supabase = createSupabaseMock({
            welcomeConfig: {
                enabled: true,
                message_text: 'Hi {first_name}! Welcome to our page.',
                buttons: []
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Jane Contact',
            profile_pic: 'https://example.com/jane.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

        const sendArgs = mocks.sendMessage.mock.calls[0];
        expect(sendArgs[3]).toBe('Hi {first_name}! Welcome to our page.');
        expect(sendArgs[4]).toBe('RESPONSE');
        expect(sendArgs[8]).toBeUndefined();
    });
});
