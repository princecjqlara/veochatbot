import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { localIdentity, localBackendFetch, localEndpoints } from './local-backend-fetch';
export { localBackendFetch } from './local-backend-fetch';

export const localBrowserEnabled = () => process.env.NEXT_PUBLIC_VEO_LOCAL_TEST === 'true' || process.env.NEXT_PUBLIC_VEO_LOCAL_BACKEND === 'true';
export const localServerEnabled = () => process.env.VEO_LOCAL_TEST === 'true' || process.env.VEO_LOCAL_BACKEND === 'true';
export function createLocalServerClient(signal?: AbortSignal): SupabaseClient<any, 'public', any> {
    localIdentity();
    const endpoints = localEndpoints();
    return createClient(endpoints.publicOrigin + endpoints.prefix, 'local-server', { global: { fetch: (input, init) => localBackendFetch(input,
        { ...init, signal: signal && init?.signal ? AbortSignal.any([signal, init.signal]) : signal || init?.signal }) },
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}
export function createLocalBrowserClient(): SupabaseClient<any, 'public', any> {
    // Only expiring upload capabilities work through this origin; REST/admin access is unavailable.
    const prefix = process.env.NEXT_PUBLIC_VEO_LOCAL_BACKEND === 'true' ? '/api/local-backend' : '/api/local-test';
    return createClient(window.location.origin + prefix, 'local-browser', {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}
