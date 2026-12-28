import { AsyncLocalStorage } from 'node:async_hooks';
import type {getSupabaseAdmin} from './supabase';
export const veoEventReplay = new AsyncLocalStorage<boolean>();
export const peerEventClient = new AsyncLocalStorage<ReturnType<typeof getSupabaseAdmin>>();

export const replayFailureStages = [
    'page', 'referral', 'contact_read', 'contact_save', 'ad_source', 'history',
    'state', 'reply_claim', 'reply_send', 'reply_credits', 'event', 'timestamp'
] as const;
export type ReplayFailureStage = typeof replayFailureStages[number];
