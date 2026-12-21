import { createHash, randomUUID } from 'node:crypto';
import { hash, compare } from 'bcryptjs';
import { getSupabaseAdmin } from './supabase';
import { readVeoRpc } from './veo-report-read';
import { isSupabaseUnavailable } from './supabase-errors';

export const workspaceEnabled = () => process.env.VEO_WORKSPACE_ENABLED === 'true';
export const roles = ['member', 'manager', 'team_leader', 'owner'] as const;
export type WorkspaceRole = typeof roles[number];
export type WorkspaceScope = { user_id: string; tenant_id: string; role: WorkspaceRole; page_ids: string[]; worker_ids: string[]; launch_at: string | null; telegram_username?: string | null; telegram_profile_completed_at?: string | null; reviewed_deals_enabled?: boolean; supervisor_submissions_enabled?: boolean };
export const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

// Prehash avoids bcrypt's 72-byte truncation while accepting every nonempty password.
const passwordInput = (password: string) => createHash('sha256').update(password, 'utf8').digest('base64');
export async function passwordHash(password: string) {
    if (typeof password !== 'string' || password.length === 0) throw new Error('Enter a password');
    return 'veo-sha256:' + await hash(passwordInput(password), 12);
}
export async function passwordMatches(password: string, stored: string) {
    if (!password || !stored?.startsWith('veo-sha256:')) return false;
    return compare(passwordInput(password), stored.slice(11));
}
const requestScopes = new WeakMap<object, Map<string, Promise<WorkspaceScope | null>>>();
const pendingScopes = new Map<string, Promise<WorkspaceScope | null>>();
async function readWorkspaceScope(userId: string): Promise<WorkspaceScope | null> {
    const { data, error } = await readVeoRpc(getSupabaseAdmin(undefined, 'access'), 'veo_access_context', { p_actor: userId }, 20000);
    if (error) throw Object.assign(new Error('Workspace permissions are temporarily unavailable. Retry shortly.'), { status: 503 });
    if (data?.suspension) throw Object.assign(new Error('Your account is suspended. Contact your Manager or Team Leader.'), { status: 403, code: 'ACCOUNT_SUSPENDED', suspension: data.suspension });
    return data;
}
function currentWorkspaceScope(userId: string) {
    const pending = pendingScopes.get(userId);
    if (pending) return pending;
    const read = readWorkspaceScope(userId).finally(() => { if (pendingScopes.get(userId) === read) pendingScopes.delete(userId); });
    pendingScopes.set(userId, read);
    return read;
}
/** Reuse only within one HTTP request. The next request rechecks live access. */
export function workspaceScope(userId: string, request?: object): Promise<WorkspaceScope | null> {
    if (!request) return currentWorkspaceScope(userId);
    let scopes = requestScopes.get(request);
    if (!scopes) { scopes = new Map(); requestScopes.set(request, scopes); }
    let scope = scopes.get(userId);
    if (!scope) { scope = currentWorkspaceScope(userId); scopes.set(userId, scope); }
    return scope;
}
export async function workspaceAction(actor: string, action: string, payload: Record<string, unknown>) {
    const team = action === 'create_account' || action === 'assign_pages';
    const db = team ? getSupabaseAdmin(undefined, 'team') : getSupabaseAdmin();
    const { data, error } = await db.rpc('veo_action', { p_actor: actor, p_action: action, p_data: payload });
    if (team && error && isSupabaseUnavailable(error)) {
        throw Object.assign(new Error('Refresh Accounts & Teams to check whether the change was saved before retrying.'), { status: 503, code: 'TEAM_SAVE_UNCONFIRMED' });
    }
    if (error) throw Object.assign(new Error(error.code === '57014' ? 'The save timed out. Recheck the saved record before trying again.' : error.message), { status: error.code === '42501' ? 403 : error.code === '23505' ? 409 : error.code === '57014' ? 503 : 400 });
    return data;
}
export async function createWorkspaceAccount(actor: string, body: any) {
    if (!roles.includes(body.role) || typeof body.email !== 'string' || body.email.trim().length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()) ||
        !uuid(body.parent_id) || !Array.isArray(body.page_ids) || (!body.page_ids.length && body.role !== 'member') || !body.page_ids.every(uuid) ||
        typeof body.name !== 'string' || !body.name.trim()) throw new Error('Name, email, role, supervisor and pages are required');
    return workspaceAction(actor, 'create_account', { ...body, name: body.name.trim(), user_id: randomUUID(), email: body.email.trim().toLowerCase(), password_hash: await passwordHash(body.password), password: undefined });
}
export const philippineDate = (date = new Date()) => new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
