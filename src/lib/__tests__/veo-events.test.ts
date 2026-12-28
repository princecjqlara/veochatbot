import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
const mocks = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => mocks }));
import { processWorkspaceEvents, receiveWorkspaceEvents } from '@/lib/veo-events';
import { veoEventReplay } from '@/lib/veo-event-context';
import { SHARD_OWNER, SHARD_PROJECT } from '@/lib/veo-shard-history.mjs';
import { inboxCodec } from '@/lib/veo-customer-shards.mjs';
beforeEach(() => { vi.stubEnv('VEO_WORKSPACE_ENABLED','false'); });
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('durable launch-period webhook processing', () => {
    function inbound(payload: unknown, secret = 'test-secret') {
        const body = JSON.stringify(payload);
        return new Request('https://app.test/api/facebook/webhook', { method: 'POST', body, headers: {
            'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')
        } });
    }
    it('uses the signed webhook replay path for a leased remote conversation',async()=>{
        vi.stubEnv('VEO_WORKSPACE_ENABLED','true');
        vi.stubEnv('VEO_CONVERSATION_ROUTING','true');
        vi.stubEnv('FACEBOOK_APP_SECRET','test-secret');
        vi.stubEnv('VEO_SHARD_02_SECRET_KEY','fixture');
        vi.stubEnv('VEO_SHARD_02_PROJECT_REF',SHARD_PROJECT);
        vi.stubEnv('VEO_SHARD_02_SUPABASE_URL','https://'+SHARD_PROJECT+'.supabase.co');
        vi.stubEnv('VEO_SHARD_02_DATA_KEY',Buffer.alloc(32,9).toString('base64url'));
        const lease={owner:SHARD_OWNER,tenant:'tenant',page:'page',peer:'777',seq:'1',key:'111:messaging:x',digest:'proof',attempt:1};
        const codec=inboxCodec(lease);
        const payload={object:'page',entry:[{id:'111',messaging:[{message:{mid:'x'}}]}]};
        const event={p_key:lease.key,p_fb_page:'111',p_payload:payload};
        vi.stubGlobal('fetch',vi.fn(async()=>Response.json({[codec.handle]:codec.seal(JSON.stringify(event))})));
        const ops:string[]=[];
        mocks.rpc.mockImplementation(async(name,args)=>{
            if(name==='veo_conversation_queue'){
                ops.push(args.p_op);
                if(args.p_op==='claim')return {data:[lease]};
                if(args.p_op==='validate')return {data:args.p_args.event.p_key===lease.key};
                if(args.p_op==='finish')return {data:args.p_args.succeeded};
            }
            if(name==='veo_storage_status')return {data:{optional_work_paused:false}};
            return {data:true};
        });
        const handler=vi.fn(async(req:Request)=>{
            expect(veoEventReplay.getStore()).toBe(true);
            expect(req.headers.get('x-hub-signature-256')).toBe(inbound(payload).headers.get('x-hub-signature-256'));
            expect(await req.json()).toEqual(payload);
            return new Response('');
        });
        expect(await processWorkspaceEvents(handler,'https://veo.test',20000,{maxEvents:1})).toBe(1);
        expect(handler).toHaveBeenCalledOnce();
        expect(ops).toEqual(['claim','validate','finish']);
        expect(mocks.from).not.toHaveBeenCalled();
    });
    it('wakes only after all chunks persist and keeps the durable acknowledgment if waking fails',async()=>{
        vi.stubEnv('FACEBOOK_APP_SECRET','test-secret');vi.spyOn(console,'warn').mockImplementation(()=>{});
        const payload={object:'page',entry:[{id:'page',messaging:[{timestamp:Date.now(),message:{mid:'wake'}}]}]};
        const wake=vi.fn(()=>{expect(mocks.rpc).toHaveBeenCalled();throw Error('wake unavailable');});
        mocks.rpc.mockResolvedValueOnce({data:true});expect((await receiveWorkspaceEvents(inbound(payload),wake)).status).toBe(200);expect(wake).toHaveBeenCalledOnce();
        wake.mockClear();mocks.rpc.mockResolvedValueOnce({error:{code:'57014'}});
        expect((await receiveWorkspaceEvents(inbound(payload),wake)).status).toBe(503);expect(wake).not.toHaveBeenCalled();
        expect((await receiveWorkspaceEvents(inbound({object:'page',entry:[]}),wake)).status).toBe(200);expect(wake).not.toHaveBeenCalled();
    });
    it('acknowledges signed app-level notifications without database work or redelivery loops', async () => {
        vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
        for (const object of ['ad_account', 'permissions', 'user', 'managed_meta_account']) {
            const response = await receiveWorkspaceEvents(inbound({ object, entry: [] }));
            expect(response.status).toBe(200);expect(await response.json()).toMatchObject({ received: true, ignored: object });
        }
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect((await receiveWorkspaceEvents(inbound({ object: 'permissions' }, 'wrong-secret'))).status).toBe(401);
        expect((await receiveWorkspaceEvents(inbound({ object: 'page', entry: [null] }))).status).toBe(400);
    });
    it('deduplicates a delivery batch and never acknowledges a customer event before persistence', async () => {
        vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
        const event = { timestamp: Date.now() - 1000, message: { mid: 'message-1', text: 'hello' } };
        const payload = { object: 'page', entry: [{ id: 'page-1', messaging: [event, event] }] };
        mocks.rpc.mockResolvedValueOnce({ data: true });
        expect((await receiveWorkspaceEvents(inbound(payload))).status).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledOnce();
        expect(mocks.rpc).toHaveBeenCalledWith('veo_ingest_events', { p_events: [expect.objectContaining({ p_fb_page: 'page-1', p_key: 'page-1:messaging:message-1' })] });
        mocks.rpc.mockResolvedValueOnce({ error: { code: 'SUPABASE_RATE_LIMITED' } });
        const response = await receiveWorkspaceEvents(inbound(payload));
        expect(response.status).toBe(503);expect(response.headers.get('retry-after')).toBe('30');
    });
    it('persists fifty events per transaction and retains retry on a failed later chunk', async () => {
        vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
        const payload = { object: 'page', entry: [{ id: 'page-1', messaging: Array.from({ length: 101 }, (_, i) => ({ timestamp: Date.now() - 1000, message: { mid: `message-${i}` } })) }] };
        mocks.rpc.mockResolvedValue({ data: { accepted: 50, ignored: 0 } });
        expect((await receiveWorkspaceEvents(inbound(payload))).status).toBe(200);
        expect(mocks.rpc.mock.calls.map(([, args]) => args.p_events.length)).toEqual([50, 50, 1]);
        mocks.rpc.mockReset().mockResolvedValueOnce({ data: { accepted: 50 } }).mockResolvedValueOnce({ error: { code: '55P03' } });
        expect((await receiveWorkspaceEvents(inbound(payload))).status).toBe(503);
        expect(mocks.rpc).toHaveBeenCalledTimes(2);
    });
    it('rejects malformed signed event arrays without partial persistence and accepts empty notifications without a database call', async () => {
        vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
        const valid = { timestamp: Date.now(), message: { mid: 'good' } };
        for (const bad of [{ messaging: {} }, { messaging: [valid, null] }]) {
            expect((await receiveWorkspaceEvents(inbound({ object: 'page', entry: [{ id: 'page-1', ...bad }] }))).status).toBe(400);
        }
        expect((await receiveWorkspaceEvents(inbound({ object: 'page', entry: [] }))).status).toBe(200);
        expect(mocks.rpc).not.toHaveBeenCalled();
    });
    it('ends a stalled webhook batch within eight seconds and asks Meta to retry', async () => {
        vi.useFakeTimers();
        try {
            vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');mocks.rpc.mockImplementation(() => new Promise(() => {}));
            const pending = receiveWorkspaceEvents(inbound({ object: 'page', entry: [{ id: 'page', messaging: [
                { timestamp: Date.now() - 1000, message: { mid: 'stalled' } }
            ] }] }));
            await vi.advanceTimersByTimeAsync(8000);
            expect((await pending).status).toBe(503);
        } finally { vi.useRealTimers(); }
    });
    it('does not claim or replay events when another serverless drain owns the shared lease', async () => {
        vi.stubEnv('VEO_WORKSPACE_ENABLED','true');mocks.rpc.mockResolvedValue({data:false});
        const handler=vi.fn();expect(await processWorkspaceEvents(handler,'https://veo.test')).toBe(0);
        expect(mocks.rpc).toHaveBeenCalledTimes(1);expect(mocks.rpc).toHaveBeenCalledWith('veo_claim_background_job',{p_job:'event-drain',p_owner:expect.any(String)});
        expect(handler).not.toHaveBeenCalled();expect(mocks.from).not.toHaveBeenCalled();
    });
    it('rechecks pressure between leases and reduces four conversation lanes to one without dropping events', async () => {
        vi.stubEnv('VEO_WORKSPACE_ENABLED','true');vi.stubEnv('FACEBOOK_APP_SECRET','test-secret');
        let healthReads=0,claims=0;
        mocks.rpc.mockImplementation(async name=>{
            if(name==='veo_storage_status')return{data:{optional_work_paused:healthReads++>0}};
            if(name==='veo_claim_events'){const batch=claims++;return{data:batch<2?Array.from({length:batch===0?4:2},(_,i)=>({event_key:batch+':'+i,attempts:1,payload:{batch}})):[]};}
            return{data:true};
        });
        mocks.from.mockImplementation(()=>{const q:any={update:()=>q,eq:()=>q,then:(done:any)=>Promise.resolve({error:null}).then(done)};return q;});
        let inFlight=0;const maximum=[0,0];
        const handler=vi.fn(async request=>{const {batch}=await request.json();inFlight++;maximum[batch]=Math.max(maximum[batch],inFlight);await Promise.resolve();inFlight--;return new Response('');});
        expect(await processWorkspaceEvents(handler,'https://veo.test')).toBe(6);expect(maximum).toEqual([4,1]);
        expect(mocks.rpc.mock.calls.filter(([name])=>name==='veo_claim_events').map(([,args])=>args.p_limit)).toEqual([20,4,4]);
        expect(mocks.rpc).toHaveBeenCalledWith('veo_release_background_job',{p_job:'event-drain',p_owner:expect.any(String)});
    });
    it('releases the run lease without claiming events when capacity cannot be checked',async()=>{
        vi.stubEnv('VEO_WORKSPACE_ENABLED','true');mocks.rpc.mockImplementation(async name=>name==='veo_storage_status'?{error:{message:'offline'}}:{data:true});
        await expect(processWorkspaceEvents(vi.fn(),'https://veo.test')).rejects.toThrow('capacity');
        expect(mocks.rpc.mock.calls.some(([name])=>name==='veo_claim_events')).toBe(false);
        expect(mocks.rpc).toHaveBeenCalledWith('veo_release_background_job',{p_job:'event-drain',p_owner:expect.any(String)});
    });
    it.each([['reply_credits',1,600],['reply_credits',10,21600],['reply_send',1,60]] as const)(
        'keeps %s queued on attempt %i with a %i second delay', async (stage,attempts,seconds) => {
            vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
            const now = Date.now();
            vi.spyOn(Date, 'now').mockReturnValue(now);
            mocks.rpc.mockResolvedValueOnce({data:[{event_key:'event',attempts,payload:{}}]}).mockResolvedValue({data:[]});
            const update = vi.fn().mockReturnThis();
            mocks.from.mockReturnValue({update,eq:vi.fn().mockReturnThis()});
            await processWorkspaceEvents(async () => new Response('', {
                status:500,headers:{'x-veo-failure-stage':stage}
            }), 'https://veo.test');
            expect(update).toHaveBeenCalledWith(expect.objectContaining({
                status:'queued',last_error:'Event processing returned 500 at '+stage,
                next_attempt_at:new Date(now+seconds*1000).toISOString()
            }));
        });
    it('backs off persistent failures and only records known categories', async () => {
        vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        mocks.rpc.mockResolvedValueOnce({ data: ['state', 'private'].map(stage => ({
            event_key: stage, attempts: 390, payload: { stage }
        })) }).mockResolvedValue({ data: [] });
        const writes: any[] = [];
        mocks.from.mockImplementation(() => {
            const q: any = { update: (value: any) => { writes.push(value); return q; }, eq: () => q,
                then: (done: any) => Promise.resolve({ error: null }).then(done) };
            return q;
        });
        await processWorkspaceEvents(async request => new Response('', {
            status: 500, headers: { 'x-veo-failure-stage': (await request.json()).stage }
        }), 'https://veo.test');
        expect(writes.map(w => w.last_error).sort()).toEqual(['Event processing returned 500', 'Event processing returned 500 at state']);
        for (const w of writes) expect(Date.parse(w.next_attempt_at) - now).toBe(6 * 3600000);
    });
    it('retains failed events for retry while committing successful events and fences acknowledgments by attempt', async () => {
        vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
        const events = [{ event_key: 'success', attempts: 1, payload: { object: 'page', entry: [] } }, { event_key: 'retry', attempts: 2, payload: { object: 'page', entry: [] } }];
        mocks.rpc.mockResolvedValueOnce({ data: events, error: null }).mockResolvedValue({ data: [], error: null });
        const writes: any[] = [], predicates: any[] = [];
        mocks.from.mockImplementation(() => ({ update: (value: any) => {
            writes.push(value);
            const q: any = { eq: (key: string, value: any) => { predicates.push([key, value]); return q; }, then: (done: any) => Promise.resolve({ error: null }).then(done) };
            return q;
        } }));
        let calls = 0;
        const processed = await processWorkspaceEvents(async request => {
            expect(veoEventReplay.getStore()).toBe(true);
            expect(request.headers.get('x-hub-signature-256')).toMatch(/^sha256=/);
            return new Response('', { status: ++calls === 1 ? 200 : 503 });
        }, 'https://veo.test');
        expect(processed).toBe(2);
        expect(writes[0]).toMatchObject({ status: 'done', last_error: null });
        expect(writes[1]).toMatchObject({ status: 'queued', last_error: 'Event processing returned 503' });
        expect(predicates).toContainEqual(['attempts', 1]); expect(predicates).toContainEqual(['attempts', 2]);
        expect(veoEventReplay.getStore()).toBeUndefined();
    });
    it('drains successive leases with at most four separate conversations in flight', async () => {
        vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
        const events = Array.from({ length: 45 }, (_, i) => ({ event_key: String(i), attempts: 1, payload: { object: 'page', entry: [] } }));
        mocks.rpc.mockResolvedValueOnce({ data: events.slice(0,20) }).mockResolvedValueOnce({ data: events.slice(20,40) }).mockResolvedValueOnce({ data: events.slice(40) }).mockResolvedValue({ data: [] });
        mocks.from.mockImplementation(() => { const q: any = { update: () => q, eq: () => q, then: (done: any) => Promise.resolve({ error: null }).then(done) }; return q; });
        let inFlight = 0, maximum = 0;
        const handler = vi.fn(async () => { inFlight++; maximum = Math.max(maximum, inFlight); await Promise.resolve(); inFlight--; return new Response(''); });
        expect(await processWorkspaceEvents(handler, 'https://veo.test')).toBe(45);
        expect(maximum).toBe(4); expect(handler).toHaveBeenCalledTimes(45); expect(mocks.rpc).toHaveBeenCalledTimes(4);
    });
    it('keeps a conversation serial even if a lease unexpectedly contains more than one of its events', async () => {
        vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
        const events = Array.from({ length: 6 }, (_, i) => ({ event_key: String(i), conversation_key: i < 4 ? 'same-client' : String(i), attempts: 1, payload: { id: i } }));
        mocks.rpc.mockResolvedValueOnce({ data: events }).mockResolvedValue({ data: [] });
        mocks.from.mockImplementation(() => { const q: any = { update: () => q, eq: () => q, then: (done: any) => Promise.resolve({ error: null }).then(done) }; return q; });
        const order: number[] = []; let active = 0, max = 0;
        expect(await processWorkspaceEvents(async request => {
            const { id } = await request.json();
            if (id < 4) { active++; max = Math.max(max, active); }
            await Promise.resolve();
            if (id < 4) { order.push(id); active--; }
            return new Response('');
        }, 'https://veo.test')).toBe(6);
        expect(order).toEqual([0,1,2,3]); expect(max).toBe(1);
    });
    it('releases the rest of a lease at the time limit without invoking their handler', async () => {
        vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
        let now = 0; vi.spyOn(Date, 'now').mockImplementation(() => now);
        mocks.rpc.mockResolvedValue({ data: [{ event_key: 'first', conversation_key: 'same', attempts: 2, payload: {} }, { event_key: 'release', conversation_key: 'same', attempts: 3, payload: {} }] });
        const writes: any[] = [];
        mocks.from.mockImplementation(() => { const q: any = { update: (value: any) => { writes.push(value); return q; }, eq: () => q, then: (done: any) => Promise.resolve({ error: null }).then(done) }; return q; });
        const handler = vi.fn(async () => { now = 210001; return new Response(''); });
        expect(await processWorkspaceEvents(handler, 'https://veo.test')).toBe(1);
        expect(handler).toHaveBeenCalledTimes(1); expect(mocks.rpc).toHaveBeenCalledTimes(1);
        expect(writes[1]).toEqual({ status: 'queued', lease_until: null });
    });
    it('caps a fast worker at 200 attempts so maintenance and handoffs keep their execution budget', async () => {
        vi.stubEnv('FACEBOOK_APP_SECRET', 'test-secret');
        mocks.rpc.mockResolvedValue({ data: Array.from({ length: 20 }, (_, i) => ({ event_key: String(i), attempts: 1, payload: {} })) });
        mocks.from.mockImplementation(() => { const q: any = { update: () => q, eq: () => q, then: (done: any) => Promise.resolve({ error: null }).then(done) }; return q; });
        const handler = vi.fn(async () => new Response(''));
        expect(await processWorkspaceEvents(handler, 'https://veo.test')).toBe(200);
        expect(mocks.rpc).toHaveBeenCalledTimes(10);
    });
});
