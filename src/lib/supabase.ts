import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {assertVeoDatabaseUrl} from './veo-database-scope';
import { supabaseFetch } from './supabase-fetch';
import { createSupabaseAvailabilityGate } from './supabase-availability';
import { createLocalBrowserClient, createLocalServerClient, localBrowserEnabled, localServerEnabled } from './local-backend';

function getSupabaseUrl() {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
    if (!url) {
        throw new Error('Missing Supabase URL. Set NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL for server-only usage).');
    }
    assertVeoDatabaseUrl(url);
    return url;
}

function getSupabaseAnonKey() {
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY;
    if (!key) {
        throw new Error('Missing Supabase anon key. Set NEXT_PUBLIC_SUPABASE_ANON_KEY (or SUPABASE_ANON_KEY for server-only usage).');
    }
    return key;
}

function getSupabaseServiceKey() {
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!key) {
        throw new Error('Missing Supabase service role key. Set SUPABASE_SERVICE_ROLE_KEY.');
    }
    return key;
}

type GenericSupabaseClient = SupabaseClient<any, 'public', any>;

let supabaseBrowserClient: GenericSupabaseClient | null = null;
type Purpose = 'default' | 'access' | 'login' | 'team' | 'interactive' | 'ingest' | 'calendar' | 'reports' | 'receipts';
const serverClients: Partial<Record<Purpose, GenericSupabaseClient>> = {};
// A server request makes one attempt. Retrying at every layer multiplies load
// during an outage; the gate allows one recovery probe after a short cooldown.
const adminFetch = createSupabaseAvailabilityGate((input, init) => supabaseFetch(input, init, 1));
// A failed report or background batch must not open the sign-in/permission
// circuit. Access still checks the live database and has its own outage gate.
const accessFetch = createSupabaseAvailabilityGate((input, init) => supabaseFetch(input, init, 1), 4, ['veo_access_context']);
// Sign-in increments the attempt counter. Keep both writes independent of
// background cooldowns and concurrent permission reads, with no replay.
const loginFetch = createSupabaseAvailabilityGate((input, init) => supabaseFetch(input, init, 1), 4);
const teamFetch = createSupabaseAvailabilityGate((input, init) => supabaseFetch(input, init, 1), 2);
// Basic directory and contact reads must not inherit a heavy report/cron
// timeout. This still checks the live database and gates its own real outages.
const interactiveFetch = createSupabaseAvailabilityGate((input, init) => supabaseFetch(input, init, 1));
// Persisting live webhook events must not inherit an optional scan's outage.
// Each lane still checks the live database and has a bounded burst budget.
const ingestFetch = createSupabaseAvailabilityGate((input, init) => supabaseFetch(input, init, 1));
// Calendar fallback must not inherit a background worker's circuit state.
// Bound its reads to two slots, including across simultaneous report requests.
const calendarFetch = createSupabaseAvailabilityGate((input, init) => supabaseFetch(input, init, 1), 2,
    ['veo_scope', 'veo_calendar_inputs', 'veo_calendar_day_details', 'veo_salary_report']);
// Salary and other user-requested reports must not inherit background-job
// saturation or cooldowns. Keep their own read budget small as well.
const reportFetch = createSupabaseAvailabilityGate((input, init) => supabaseFetch(input, init, 1), 2,
    ['veo_salary_report', 'veo_calendar_finance', 'veo_operations', 'veo_employee_profile',
        'veo_business_insights', 'veo_creative_inputs', 'veo_workflow_warnings']);
// Required deal evidence and saves must survive unrelated background failures.
// Keep receipt concurrency bounded; only declared read RPCs may briefly wait.
// Writes retain one attempt and never queue or replay automatically.
const receiptFetch = createSupabaseAvailabilityGate((input, init) => supabaseFetch(input, init, 1), 2,
    ['veo_deal_review_context', 'veo_deal_review_access', 'veo_deal_reviews_page', 'veo_storage_status']);
const serverFetches = { default: adminFetch, access: accessFetch, login: loginFetch, team: teamFetch, interactive: interactiveFetch, ingest: ingestFetch, calendar: calendarFetch, reports: reportFetch, receipts: receiptFetch };

export function getSupabaseClient(): GenericSupabaseClient {
    if (!supabaseBrowserClient) {
        if (localBrowserEnabled()) return supabaseBrowserClient = createLocalBrowserClient();
        supabaseBrowserClient = createClient(getSupabaseUrl(), getSupabaseAnonKey(), { global: { fetch: supabaseFetch } });
    }
    return supabaseBrowserClient;
}

export function getSupabaseAdmin(signal?: AbortSignal, purpose: Purpose = 'default'): GenericSupabaseClient {
    if (localServerEnabled()) return createLocalServerClient(signal);
    const existing = serverClients[purpose];
    if (existing && !signal) return existing;
    const fetcher = serverFetches[purpose];
    const client = createClient(getSupabaseUrl(), getSupabaseServiceKey(), {
        global: { fetch: signal ? (input, init) => fetcher(input, {
            ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal
        }) : fetcher },
        auth: {
            autoRefreshToken: false,
            persistSession: false
        }
    });
    if (signal) return client;
    serverClients[purpose] = client;
    return client;
}
