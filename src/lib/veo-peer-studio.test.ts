import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {runStudioQueue} from './studio-worker';

const test=vi.hoisted(()=>({
    visited:[] as string[],
    original:vi.fn(),
    peers:[] as unknown[],
    wrong:false
}));
vi.mock('./supabase',()=>({getSupabaseAdmin:test.original}));
vi.mock('./page-automation-scope',()=>({getAutomationPageScope:async()=>['page']}));
vi.mock('./studio-review',()=>({
    studioPages:()=>['page'],
    currentReview:(row:{contact_id:string})=>{test.visited.push(row.contact_id);return null;}
}));
vi.mock('./video-project',()=>({productionPages:()=>['page']}));
vi.mock('./veo-peer-clients',()=>({
    createPeerClients:()=>({
        clientForOwner:(id:number)=>test.peers[id-1],
        route:({psid}:{psid:string})=>({owner:test.wrong?1:Number(psid.split('-')[0]),slot:12,generation:1})
    })
}));
function fake(owner:number){
    const rows=Array.from({length:5},(_,idx)=>({
        contact_id:owner+'-'+idx,page_id:'page',updated_at:new Date(1000*(idx*3+owner)).toISOString()
    }));
    return {
        from:(table:string)=>{
            const contacts=rows.map(r=>({id:r.contact_id,page_id:r.page_id,psid:r.contact_id}));
            const query={
                select:()=>query,in:()=>table==='contacts'?{data:contacts}:query,eq:()=>query,
                gt:()=>query,lt:()=>query,order:()=>query,limit:()=>({data:rows})
            };
            return query;
        }
    };
}
beforeEach(()=>{
    test.wrong=false;
    test.visited.length=0;
    test.peers=[1,2,3].map(fake);
    vi.stubEnv('VEO_PEER_STUDIO_ENABLED','true');
    vi.stubEnv('VEO_PEER_INBOX_CONFIG',JSON.stringify({pages:[{page:'page',tenant:'tenant'}]}));
});
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});
it('uses one five-item Studio budget across all peers',async()=>{
    await runStudioQueue();
    expect(test.visited).toEqual(['1-0','2-0','3-0','1-1','2-1']);
    expect(test.original).not.toHaveBeenCalled();
});
it('blocks the batch on ownership drift before invoking any worker',async()=>{
    test.wrong=true;
    await expect(runStudioQueue()).rejects.toThrow(/assigned/);
    expect(test.visited).toEqual([]);
    expect(test.original).not.toHaveBeenCalled();
});
