import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { historyCodec, readHistoryBatch, readShardedEvent, SHARD_OWNER, SHARD_PROJECT, THIRD_HISTORY_OWNER } from '../veo-shard-history.mjs';

const page = randomUUID(), key = 'test-key';
const line = '{"page_id":"'+page+'","event_key":"test-key","status":"done","large":9007199254740993123}';
const ptr = {tenant:randomUUID(),owner:SHARD_OWNER,page,batch:randomUUID(),
    digest:createHash('sha256').update(line).digest('hex')};
beforeEach(() => {
    vi.stubEnv('VEO_SHARD_02_READS','true');
    vi.stubEnv('VEO_SHARD_02_PROJECT_REF',SHARD_PROJECT);
    vi.stubEnv('VEO_SHARD_02_SUPABASE_URL','https://'+SHARD_PROJECT+'.supabase.co');
    vi.stubEnv('VEO_SHARD_02_SECRET_KEY','fake-server-key');
    vi.stubEnv('VEO_SHARD_02_DATA_KEY',randomBytes(32).toString('base64url'));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('isolates third-owner keys and refuses inactive, redirected or mixed-owner reads', async () => {
    const get=vi.fn();
    vi.stubGlobal('fetch',get);
    const third={...ptr,owner:THIRD_HISTORY_OWNER,key};
    vi.stubEnv('VEO_SHARD_03_DATA_KEY',process.env.VEO_SHARD_02_DATA_KEY);
    expect(()=>historyCodec(process.env,THIRD_HISTORY_OWNER)).toThrow();
    vi.stubEnv('VEO_SHARD_03_DATA_KEY',randomBytes(32).toString('base64url'));
    const store=historyCodec(process.env,THIRD_HISTORY_OWNER);
    const sealed=store.seal(store.lookup(third,key),line);
    expect(store.open(third,key,sealed)).toBe(line);
    expect(()=>historyCodec().open(ptr,key,sealed)).toThrow();
    const signal=new AbortController().signal;
    vi.stubEnv('VEO_SHARD_03_READS','false');
    await expect(readHistoryBatch([third],signal)).rejects.toThrow();
    vi.stubEnv('VEO_SHARD_03_READS','true');
    vi.stubEnv('VEO_SHARD_03_PROJECT_REF',SHARD_PROJECT);
    await expect(readHistoryBatch([third],signal)).rejects.toThrow();
    await expect(readHistoryBatch([{...ptr,key},third],signal)).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
});

it('authenticates encrypted history against the tenant, Page, event and source digest', () => {
    const codec = historyCodec(), id = codec.lookup(ptr,key), body = codec.seal(id,line);
    expect(codec.open(ptr,key,body)).toBe(line);
    expect(codec.seal(id,line)).not.toBe(body);
    expect(() => codec.open({...ptr,tenant:randomUUID()},key,body)).toThrow();
    expect(() => codec.open({...ptr,page:randomUUID()},key,body)).toThrow();
    expect(() => codec.open({...ptr,batch:randomUUID()},key,body)).toThrow();
    expect(() => codec.open({...ptr,digest:'corrupt'},key,body)).toThrow();
    expect(() => codec.open(ptr,'other',body)).toThrow();
    expect(() => codec.open(ptr,key,body.slice(0,-2))).toThrow();
});
it('checks current owner access after fetching opaque ciphertext', async () => {
    const codec = historyCodec();
    const get = vi.fn(async () => Response.json(codec.seal(codec.lookup(ptr,key),line)));
    vi.stubGlobal('fetch',get);
    const rpc = vi.fn().mockResolvedValue({data:ptr});
    const read = () => readShardedEvent({rpc},'actor',page,key,new AbortController().signal);
    expect(await read()).toBe(line);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledWith('https://'+SHARD_PROJECT+'.supabase.co/rest/v1/rpc/veo_read_sealed_event',
        expect.objectContaining({redirect:'error',cache:'no-store',body:expect.not.stringContaining(key)}));
    rpc.mockResolvedValueOnce({data:ptr}).mockResolvedValueOnce({error:{code:'42501'}});
    await expect(read()).rejects.toMatchObject({code:'42501'});
});
it('never contacts another host or silently accepts a missing shard record', async () => {
    const get = vi.fn(async () => Response.json(null));
    vi.stubGlobal('fetch', get);
    const rpc = vi.fn().mockResolvedValue({data:ptr});
    const read = () => readShardedEvent({rpc},'actor',page,key,new AbortController().signal);
    rpc.mockResolvedValueOnce({data:null});
    expect(await read()).toBeNull();
    vi.stubEnv('VEO_SHARD_02_SUPABASE_URL','https://other.invalid');
    await expect(read()).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    vi.stubEnv('VEO_SHARD_02_SUPABASE_URL','https://'+SHARD_PROJECT+'.supabase.co');
    await expect(read()).rejects.toThrow();
    expect(get).toHaveBeenCalledOnce();
});

it('hydrates encrypted historical reports by opaque lookup and rejects missing records',async()=>{
    const {resolveExportHistory,resolveDemographicHistory}=await import('../veo-routed-reporting');
    const at='2026-01-01T00:00:00Z';
    const codec=historyCodec();
    const records:Record<string,string>={};
    const events=Array.from({length:26},(_,i)=>{
        const mid='msg'+i, event_key='111:messaging:'+mid;
        const payload={object:'page',entry:[{id:'111',messaging:[{
            sender:{id:'222'},recipient:{id:'111'},message:{mid,text:'historical sample'}}]}]};
        const raw=JSON.stringify({page_id:page,event_key,occurred_at:at,payload,status:'done'});
        const route={...ptr,key:event_key,peer:'222',seq:'history:'+event_key,digest:createHash('sha256').update(raw).digest('hex')};
        const id=codec.lookup(route,event_key);
        records[id]=codec.seal(id,raw);
        return {event_key,occurred_at:at,messages:[{s:'222',r:'111',route}]};
    });
    const fetchBatch=vi.fn(async (_url:string,init:RequestInit)=>{
        const {p_items}=JSON.parse(String(init.body));
        expect(String(init.body)).not.toMatch(/messaging|historical sample/);
        return Response.json(Object.fromEntries(p_items.map(({id}:{id:string})=>[id,records[id]])));
    });
    vi.stubGlobal('fetch',fetchBatch);
    const fresh=async()=>({data:{events},error:null});
    vi.stubEnv('VEO_SHARD_02_READS','false');
    await expect(resolveExportHistory({events},page,'111',fresh)).rejects.toThrow('unavailable');
    await expect(resolveExportHistory({events:[]},page,'111',fresh)).resolves.toEqual([]);
    expect(fetchBatch).not.toHaveBeenCalled();
    vi.stubEnv('VEO_SHARD_02_READS','true');
    const rows=await resolveExportHistory({events},page,'111',fresh);
    expect(fetchBatch).toHaveBeenCalledTimes(2);
    expect(rows[25].messages[0]).toEqual({s:'222',r:'111',m:'msg25',t:'historical sample',a:false});
    const source={messages:[{sender:'customer',at,id:'msg0',text:null,route:events[0].messages[0].route}]};
    expect((await resolveDemographicHistory(source,async()=>({data:source,error:null})))[0].text).toBe('historical sample');
    delete records[Object.keys(records)[0]];
    await expect(resolveExportHistory({events},page,'111',fresh)).rejects.toThrow('unavailable');
});
