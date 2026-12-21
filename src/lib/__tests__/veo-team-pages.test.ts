import { expect, it, vi } from 'vitest';
import { readTeamPages, supervisorPages } from '../veo-team-pages';
import type { WorkspaceScope } from '../veo-workspace';

const scope = {role:'manager',tenant_id:'t',page_ids:['a','b']} as WorkspaceScope;
function setup(rows: unknown[]) {
    const query: any = { select: vi.fn(() => query), eq: vi.fn(() => query), in: vi.fn(() => query),
        abortSignal: async () => ({data:rows}) };
    return {from:vi.fn(() => query),query};
}
it('loads only workspace-authorized Page names with no Facebook probe or tokens',async()=>{
    const db=setup([{id:'a',name:'Z',access_token:'private'},{id:'b',name:'A'}]);
    const pages=await readTeamPages(db,scope);
    expect(pages).toEqual([{id:'b',name:'A'},{id:'a',name:'Z'}]);
    expect(db.query.select).toHaveBeenCalledWith('id,name');
    expect(db.query.eq).toHaveBeenCalledWith('veo_tenant_id','t');
    expect(db.query.eq).toHaveBeenCalledWith('veo_enabled',true);
    expect(db.query.in).toHaveBeenCalledWith('id',['a','b']);
    expect(supervisorPages(pages,[{id:'parent',page_ids:['a','foreign']}],'parent')).toEqual([{id:'a',name:'Z'}]);
    expect(supervisorPages(pages,[{id:'parent',active:false,page_ids:['a']}],'parent')).toEqual([]);
    const departed = { id:'departed', parent_id:'parent', active:false, departed_at:'2026-12-01', page_ids:[] };
    expect(supervisorPages(pages,[departed,{id:'parent',page_ids:['b']}],'departed')).toEqual([{id:'b',name:'A'}]);
    expect(supervisorPages(pages,[{...departed,parent_id:'departed'}],'departed')).toEqual([]);
});
it('blocks editing if the directory is incomplete or out of scope',async()=>{
    for(const rows of [[{id:'a'}],[{id:'a'},{id:'foreign'}]]) {
        await expect(readTeamPages(setup(rows),scope)).rejects.toMatchObject({status:503});
    }
});
it('skips administrative Page reads for members', async()=>{
    const db=setup([]);
    expect(await readTeamPages(db,{...scope,role:'member'})).toEqual([]);
    expect(db.from).not.toHaveBeenCalled();
});
