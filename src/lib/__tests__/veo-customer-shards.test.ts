import {randomBytes} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {customerCodec,customerFinancials,customerStore} from '../veo-customer-shards.mjs';
import {SHARD_OWNER,SHARD_PROJECT} from '../veo-shard-history.mjs';

const contact={id:'client',page_id:'page'};
const scope={user_id:'actor',tenant_id:'tenant'};
const route={owner:SHARD_OWNER,slot:640,generation:'1',version:'original',
    customer:contact.id,page:contact.page_id,tenant:scope.tenant_id,workers:['seller']};
function build(amount=100) {
    return JSON.stringify({
        orders:['seller','other'].map(seller_id=>({id:seller_id,contact_id:'client',tenant_id:'tenant',page_id:'page',seller_id})),
        payments:['seller','other'].map(order_id=>({order_id,page_id:'page',amount_minor:amount})),
        closed_deals:[{seller_id:'seller'},{seller_id:'other'}]
    });
}
const signal=new AbortController().signal;
const run=(rpc:ReturnType<typeof vi.fn>,store:typeof customerStore)=>
    customerFinancials({rpc},scope,contact,['seller'],signal,store);
beforeEach(()=>{
    vi.stubEnv('VEO_SHARD_02_DATA_KEY',randomBytes(32).toString('base64url'));
    vi.stubEnv('VEO_SHARD_02_PROJECT_REF',SHARD_PROJECT);
    vi.stubEnv('VEO_SHARD_02_SUPABASE_URL','https://'+SHARD_PROJECT+'.supabase.co');
    vi.stubEnv('VEO_SHARD_02_SECRET_KEY','fixture');
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
it('keeps local assignments on Core and filters all three result sets to the current branch',async()=>{
    const store=vi.fn();
    const data=await run(vi.fn().mockResolvedValue({data:{...route,owner:null,body:build()}}),store);
    expect(data).toEqual({orders:[expect.objectContaining({id:'seller'})],
        payments:[expect.objectContaining({order_id:'seller'})],closedDeals:[{seller_id:'seller'}]});
    expect(store).not.toHaveBeenCalled();
});
it('skips the remote store only when the authorized source confirms no financial rows',async()=>{
    const store=vi.fn();
    const rpc=vi.fn().mockResolvedValue({data:{...route,empty:true,body:JSON.stringify({
        orders:[],payments:[],closed_deals:[]
    })}});
    expect(await run(rpc,store)).toEqual({orders:[],payments:[],closedDeals:[]});
    expect(store).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledOnce();
});
it('reads only the assigned shard and rechecks access and revision before returning data',async()=>{
    const rpc=vi.fn().mockResolvedValue({data:route});
    const codec=customerCodec(route);
    const store=vi.fn().mockResolvedValue({stamp:codec.stamp,body:codec.seal(build(125))});
    const result=await run(rpc,store);
    expect(result.payments).toHaveLength(1);
    expect(result.payments[0].amount_minor).toBe(125);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(store).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(store.mock.calls)).not.toContain('client');
    expect(JSON.stringify(store.mock.calls)).not.toContain('seller');
    rpc.mockResolvedValueOnce({data:route}).mockResolvedValueOnce({error:{code:'42501'}});
    await expect(run(rpc,store)).rejects.toMatchObject({status:403});
});
it('rejects a changed tenant, branch, or unsupported owner',async()=>{
    for(const patch of [{tenant:'foreign'},{workers:[]},{owner:'unexpected'}]){
        const store=vi.fn();
        await expect(run(vi.fn().mockResolvedValue({data:{...route,...patch}}),store)).rejects.toThrow();
        expect(store).not.toHaveBeenCalled();
    }
});
it('returns the current source if a payment changes during a read',async()=>{
    const codec=customerCodec(route);
    const store=vi.fn().mockResolvedValue({stamp:codec.stamp,body:codec.seal(build(10))});
    const latest={...route,version:'changed',body:build(300)};
    const rpc=vi.fn().mockResolvedValueOnce({data:route}).mockResolvedValue({data:latest});
    expect((await run(rpc,store)).payments[0].amount_minor).toEqual(300);
    expect(store).toHaveBeenCalledOnce();
});
it('refreshes a missing projection with an encrypted conditional write',async()=>{
    const store=vi.fn().mockResolvedValue({stamp:'older',body:null});
    const rpc=vi.fn().mockResolvedValueOnce({data:route}).mockResolvedValue({data:{...route,body:build()}});
    await run(rpc,store);
    expect(store).toHaveBeenCalledTimes(2);
    const update=store.mock.calls[1][0];
    expect(update.p_expected).toBe('older');
    expect(customerCodec(route).open(update.p_body)).toBe(build());
    expect(()=>customerCodec({...route,generation:'2'}).open(update.p_body)).toThrow();
    expect(()=>customerCodec({...route,customer:'new'}).open(update.p_body)).toThrow();
});
it('uses the transaction source on outage or corruption and never fabricates zero revenue',async()=>{
    const rpc=vi.fn().mockResolvedValue({data:{...route,body:build()}});
    for(const store of [vi.fn().mockRejectedValue(new Error('offline')),
        vi.fn().mockResolvedValue({stamp:customerCodec(route).stamp,body:'corrupt'})]){
        expect((await run(rpc,store)).payments[0].amount_minor).toBe(100);
    }
    await expect(run(vi.fn().mockResolvedValue({error:{code:'57014'}}),vi.fn())).rejects.toMatchObject({status:503});
});
it('rechecks Core access without contacting the owner if the projection key is unavailable',async()=>{
    vi.stubEnv('VEO_SHARD_02_DATA_KEY',undefined);
    const store=vi.fn();
    const rpc=vi.fn().mockResolvedValueOnce({data:route}).mockResolvedValueOnce({data:{...route,body:build(120)}});
    expect((await run(rpc,store)).payments[0].amount_minor).toBe(120);
    expect(rpc).toHaveBeenLastCalledWith('veo_customer_route',expect.objectContaining({p_build:true}));
    rpc.mockResolvedValueOnce({data:route}).mockResolvedValueOnce({error:{code:'42501'}});
    await expect(run(rpc,store)).rejects.toMatchObject({status:403});
    expect(store).not.toHaveBeenCalled();
});
it('rejects an unrecognized destination even on the empty profile shortcut',async()=>{
    const data={...route,owner:'unknown',empty:true,body:build()};
    await expect(run(vi.fn().mockResolvedValue({data}),vi.fn())).rejects.toMatchObject({status:503});
});
it('refuses to send credentials to an unrecognized project',async()=>{
    const fetch=vi.fn();
    vi.stubGlobal('fetch',fetch);
    vi.stubEnv('VEO_SHARD_02_SUPABASE_URL','https://unrelated.invalid');
    await expect(customerStore({p_owner:SHARD_OWNER},signal)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
});
