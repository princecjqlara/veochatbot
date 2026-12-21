import type { WorkspaceScope } from './veo-workspace';
import { readVeoReport } from './veo-report-read';
import { SUPABASE_IN_FILTER_BATCH_SIZE } from './supabase-pagination';

export type TeamPage = { id: string; name: string };
type Account = { id: string; parent_id?: string; active?: boolean; departed_at?: string | null; page_ids: string[] };

// Page grants follow the workspace hierarchy. A Facebook connection probe
// cannot establish permission or safely supply a replacement grant list.
export async function readTeamPages(db: any, scope: WorkspaceScope): Promise<TeamPage[]> {
    if (scope.role === 'member' || !scope.page_ids?.length) return [];
    const ids = [...new Set(scope.page_ids)];
    const pages: TeamPage[] = [];
    for (let i = 0; i < ids.length; i += SUPABASE_IN_FILTER_BATCH_SIZE) {
        const batch = ids.slice(i, i + SUPABASE_IN_FILTER_BATCH_SIZE);
        const result = await readVeoReport(signal => db.from('pages').select('id,name')
            .eq('veo_tenant_id', scope.tenant_id).eq('veo_enabled', true).in('id', batch).abortSignal(signal), 12000);
        const rows: TeamPage[] = result.data || [];
        if (result.error || rows.length !== batch.length || !batch.every(id => rows.some(row => row.id === id))) {
            throw Object.assign(new Error('Incomplete team Page list'), { status: 503 });
        }
        pages.push(...rows.map(({ id, name }) => ({ id, name })));
    }
    return pages.sort((a,b) => String(a.name).localeCompare(String(b.name)) || a.id.localeCompare(b.id));
}

export function supervisorPages(pages: TeamPage[], accounts: Account[], parentId?: string) {
    // Match veo_grant_parent for descendants of an offboarded supervisor.
    let parent = accounts.find(account => account.id === parentId);
    const seen = new Set<string>();
    while (parent?.departed_at) {
        if (seen.has(parent.id) || seen.size >= 63) return [];
        seen.add(parent.id);
        const next = parent.parent_id;
        parent = accounts.find(account => account.id === next);
    }
    if (!parent || parent.active === false) return [];
    return pages.filter(page => parent?.page_ids?.includes(page.id));
}
