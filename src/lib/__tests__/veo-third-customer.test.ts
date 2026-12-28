import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {randomBytes} from 'node:crypto';
import {customerCodec,customerFinancials,customerStore,inboxCodec} from '../veo-customer-shards.mjs';
import {SHARD_OWNER,SHARD_PROJECT,THIRD_HISTORY_OWNER} from '../veo-shard-history.mjs';
import {hostedConversationQueue,resolveSealed} from '../veo-conversation-transport';
import {resolveDemographicHistory} from '../veo-routed-reporting';

// Exercise the routing with a synthetic third project. The actual pin is
// tested separately in veo-shard-history.test.ts without publishing its ID.
vi.mock('../veo-shard-history.mjs',async original=>({
    ...await original<typeof import('../veo-shard-history.mjs')>(),
    thirdHistoryProject:(env:NodeJS.ProcessEnv)=>{
        if(env.VEO_SHARD_03_PROJECT_REF!=='third-fixture')throw Error('Unrecognized project');
        return 'third-fixture';
    }
}));
const third=THIRD_HISTORY_OWNER;
const signal=new AbortController().signal;
const profile={owner:third,tenant:'tenant',page:'page',customer:'contact',slot:712,generation:'3',version:'1',workers:['worker']};
const body=JSON.stringify({orders:[],payments:[],closed_deals:[{seller_id:'worker'}]});
const pointer=(owner:string,seq:string)=>({owner,tenant:'tenant',page:'page',peer:'777',seq,key:'111:messaging:'+seq,digest:'proof'});
const event=(seq:string)=>({p_key:'111:messaging:'+seq,p_fb_page:'111',p_at:'2026-12-01T00:00:00Z',
    p_payload:{object:'page',entry:[{id:'111',messaging:[{sender:{id:'777'},recipient:{id:'111'},message:{mid:seq,text:'msg'+seq}}]}]}});
beforeEach(()=>{
    for(const [index,project] of [['02',SHARD_PROJECT],['03','third-fixture']]){
        const prefix='VEO_SHARD_'+index+'_';
        vi.stubEnv(prefix+'READS','true');
        vi.stubEnv(prefix+'DATA_KEY',randomBytes(32).toString('base64url'));
        vi.stubEnv(prefix+'PROJECT_REF',project);
        vi.stubEnv(prefix+'SUPABASE_URL','https://'+project+'.supabase.co');
        vi.stubEnv(prefix+'SECRET_KEY','fixture'+index);
    }
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});

it('keeps profile and inbox ciphertext tied to owner, key and revision',()=>{
    const codec=customerCodec(profile),other=customerCodec({...profile,owner:SHARD_OWNER});
    const box=inboxCodec(pointer(third,'1')),otherBox=inboxCodec(pointer(SHARD_OWNER,'1'));
    expect(codec.handle).not.toBe(other.handle);
    expect(()=>other.open(codec.seal(body))).toThrow();
    expect(()=>otherBox.open(box.seal(body))).toThrow();
    expect(()=>inboxCodec({...pointer(third,'1'),digest:'changed'}).open(box.seal(body))).toThrow();
    vi.stubEnv('VEO_SHARD_03_DATA_KEY',process.env.VEO_SHARD_02_DATA_KEY);
    expect(()=>customerCodec(profile)).toThrow();
    expect(()=>inboxCodec(pointer(third,'1'))).toThrow();
});
it('authorizes the current branch before and after reading a third-owner projection',async()=>{
    const codec=customerCodec(profile);
    const mock=vi.fn(async()=>Response.json({stamp:codec.stamp,body:codec.seal(body)}));
    vi.stubGlobal('fetch',mock);
    const rpc=vi.fn().mockResolvedValue({data:profile});
    const read=()=>customerFinancials({rpc},{user_id:'actor',tenant_id:'tenant'},{id:'contact',page_id:'page'},['worker'],signal);
    expect((await read()).closedDeals).toHaveLength(1);
    expect(mock).toHaveBeenCalledWith('https://third-fixture.supabase.co/rest/v1/rpc/veo_customer_projection',
        expect.objectContaining({redirect:'error',headers:expect.objectContaining({apikey:'fixture03'})}));
    expect(rpc).toHaveBeenCalledTimes(2);
    rpc.mockResolvedValueOnce({data:profile}).mockResolvedValueOnce({error:{code:'42501'}});
    await expect(read()).rejects.toMatchObject({status:403});
});
it('never redirects a disabled, mixed or misconfigured owner to another database',async()=>{
    const mock=vi.fn();vi.stubGlobal('fetch',mock);
    const read=()=>customerStore({p_owner:third},signal);
    await expect(resolveSealed(third,[pointer(SHARD_OWNER,'1')],signal)).rejects.toThrow();
    vi.stubEnv('VEO_SHARD_03_READS','false');
    await expect(read()).rejects.toThrow();
    await expect(resolveSealed(third,[pointer(third,'1')],signal)).rejects.toThrow();
    vi.stubEnv('VEO_SHARD_03_READS','true');
    vi.stubEnv('VEO_SHARD_03_SUPABASE_URL',process.env.VEO_SHARD_02_SUPABASE_URL);
    await expect(read()).rejects.toThrow();
    expect(mock).not.toHaveBeenCalled();
});
it('keeps mixed-owner inbox reports read-only and verifies all owners before publication',async()=>{
    const messages=[pointer(SHARD_OWNER,'1'),pointer(third,'2')].map(route=>({
        route,id:route.seq,sender:'customer',at:'2026-12-01',text:null
    }));
    const mock=vi.fn(async (url:string,init:RequestInit)=>{
        const args=JSON.parse(String(init.body));
        const route=messages.find(x=>x.route.owner===args.p_owner)!.route;
        const codec=inboxCodec(route);
        expect(args.p_batch).toEqual([{id:codec.handle}]);
        expect(url).toBe('https://'+(route.owner===third?'third-fixture':SHARD_PROJECT)+'.supabase.co/rest/v1/rpc/veo_sealed_inbox');
        return Response.json({[codec.handle]:codec.seal(JSON.stringify(event(route.seq)))});
    });
    vi.stubGlobal('fetch',mock);
    const data=await resolveDemographicHistory({messages},async()=>({data:{messages},error:null}));
    expect(data.map(row=>row.text)).toEqual(['msg1','msg2']);
    expect(mock).toHaveBeenCalledTimes(2);
});
it('recovers both owners only when explicitly enabled',async()=>{
    const rpc=vi.fn().mockResolvedValue({data:[]});
    const queue=()=>hostedConversationQueue({rpc} as unknown as Parameters<typeof hostedConversationQueue>[0],signal);
    expect(await queue().recoverDue()).toMatchObject({recovered:0,unresolved:0});
    expect(rpc.mock.calls.map(c=>c[1].p_owner)).toEqual([SHARD_OWNER,third]);
    vi.stubEnv('VEO_SHARD_03_READS','false');
    expect(queue().owners).toEqual([SHARD_OWNER]);
});
