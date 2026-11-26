import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSupabaseAvailabilityGate } from '../supabase-availability';
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
it.each([429, 503])('honors the provider cooldown at HTTP %s instead of probing after two seconds', async status => {
    const upstream = vi.fn().mockResolvedValueOnce(Response.json({ code: 'RATE_LIMITED' }, { status, headers: { 'Retry-After': '90' } }))
        .mockImplementation(async () => Response.json({ ok: true }));
    const fetch = createSupabaseAvailabilityGate(upstream);
    await fetch('https://database.example');
    await vi.advanceTimersByTimeAsync(30000);
    expect((await fetch('https://database.example')).headers.get('retry-after')).toBe('60');
    expect(upstream).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60000);
    expect(await (await fetch('https://database.example')).json()).toEqual({ ok: true });
    expect(upstream).toHaveBeenCalledTimes(2);
});
it('bounds a cold burst of slow requests without queuing writes or closing healthy access', async () => {
    const finish: Array<(r: Response) => void> = [];
    const upstream = vi.fn(() => finish.length < 4 ? new Promise<Response>(resolve => finish.push(resolve)) : Promise.resolve(Response.json(true)));
    const fetch = createSupabaseAvailabilityGate(upstream);
    const active = Array.from({ length: 4 }, () => fetch('https://database.example', { method: 'POST' }));
    const excess = await Promise.all(Array.from({ length: 50 }, () => fetch('https://database.example', { method: 'POST' })));
    expect(upstream).toHaveBeenCalledTimes(4);
    for (const response of excess) expect(await response.json()).toMatchObject({ code: 'SUPABASE_CAPACITY_BUSY' });
    finish.forEach(resolve => resolve(Response.json(true)));
    const responses = await Promise.all(active);
    await Promise.all(responses.map(response => response.json()));
    expect(await (await fetch('https://database.example')).json()).toBe(true);
    expect(upstream).toHaveBeenCalledTimes(5);
});
it('lets a queued read use a response-body slot after cancellation without queueing mutations', async () => {
    const upstream = vi.fn(async () => new Response(new ReadableStream({})));
    const fetch = createSupabaseAvailabilityGate(upstream, 1);
    const response = await fetch('https://database.example');
    expect((await fetch('https://database.example', { method: 'POST' })).status).toBe(503);
    const pending = fetch('https://database.example');
    await response.body!.cancel();
    const next = await pending;
    expect(next.status).toBe(200);expect(upstream).toHaveBeenCalledTimes(2);
    await next.body!.cancel();
});
it('drains a short healthy read burst in order without returning artificial busy errors', async () => {
    const upstream = vi.fn(async () => Response.json(true));
    const fetch = createSupabaseAvailabilityGate(upstream, 2);
    const results = await Promise.all(Array.from({ length: 20 }, async () => {
        const response = await fetch('https://database.example');
        expect(response.status).toBe(200);return response.json();
    }));
    expect(results).toEqual(Array(20).fill(true));expect(upstream).toHaveBeenCalledTimes(20);
    expect(vi.getTimerCount()).toBe(0);
});
it('bounds a queued read wait and removes cancelled callers before they reach the database', async () => {
    const upstream = vi.fn(async () => new Response(new ReadableStream({})));
    const fetch = createSupabaseAvailabilityGate(upstream, 1), held = await fetch('https://database.example');
    const controller = new AbortController();
    const cancelled = expect(fetch('https://database.example', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();await cancelled;
    const pending = fetch('https://database.example');
    await vi.advanceTimersByTimeAsync(2000);
    expect((await pending).status).toBe(503);expect(upstream).toHaveBeenCalledOnce();
    await held.body!.cancel();expect(vi.getTimerCount()).toBe(0);
});
it('does not release queued reads into a newly opened provider cooldown', async () => {
    let finish!: (response: Response) => void;
    const upstream = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    const fetch = createSupabaseAvailabilityGate(upstream, 1), first = fetch('https://database.example');
    await vi.advanceTimersByTimeAsync(0);
    const waiting = fetch('https://database.example');
    finish(Response.json({ code: 'RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '60' } }));
    expect((await first).status).toBe(429);
    const response = await waiting;expect(response.status).toBe(503);expect(response.headers.get('retry-after')).toBe('60');
    expect(upstream).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
});
it('queues only explicitly declared read RPCs and keeps mutation admission separate', async () => {
    const upstream = vi.fn(async () => Response.json(true));
    const fetch = createSupabaseAvailabilityGate(upstream, 1, ['veo_access_context']);
    const held = await fetch('https://database.example/rest/v1/rpc/veo_access_context', { method: 'POST' });
    const queued = fetch('https://database.example/rest/v1/rpc/veo_access_context', { method: 'POST' });
    expect((await fetch('https://database.example/rest/v1/rpc/veo_action', { method: 'POST' })).status).toBe(503);
    expect(upstream).toHaveBeenCalledOnce();await held.json();
    expect(await (await queued).json()).toBe(true);expect(upstream).toHaveBeenCalledTimes(2);
});
it.each([500,503])('keeps an expected SQL admission deferral at HTTP %s from blocking checkpoint and lease-release writes',async status=>{
    const upstream=vi.fn().mockResolvedValueOnce(Response.json({code:'55P03',message:'Background capacity busy'},{status})).mockImplementation(async()=>Response.json(true));
    const fetch=createSupabaseAvailabilityGate(upstream);
    const deferred=await fetch('https://database.example/rpc/repair',{method:'POST'});
    expect(deferred.status).toBe(status);expect((await deferred.json()).code).toBe('55P03');
    for(const path of ['finish','release']){const response=await fetch('https://database.example/rpc/'+path,{method:'POST'});expect(response.status).toBe(200);expect(await response.json()).toBe(true);}
    expect(upstream).toHaveBeenCalledTimes(3);
});
it.each(['PGRST002','57014','53300'])('still blocks follow-up writes during a genuine %s failure',async code=>{
    const upstream=vi.fn(async()=>Response.json({code},{status:503})),fetch=createSupabaseAvailabilityGate(upstream);
    expect((await fetch('https://database.example/rpc/repair',{method:'POST'})).status).toBe(503);
    expect((await fetch('https://database.example/rpc/finish',{method:'POST'})).status).toBe(503);expect(upstream).toHaveBeenCalledOnce();
});
it('restores a recovery probe on a verified deferral while retaining the caller-visible busy result',async()=>{
    const upstream=vi.fn().mockResolvedValueOnce(Response.json({code:'PGRST002'},{status:503})).mockResolvedValueOnce(Response.json({code:'55P03'},{status:503})).mockResolvedValue(Response.json(true));
    const fetch=createSupabaseAvailabilityGate(upstream);await fetch('https://database.example');await vi.advanceTimersByTimeAsync(2000);
    expect((await (await fetch('https://database.example')).json()).code).toBe('55P03');
    const cleanup=await fetch('https://database.example/rpc/release',{method:'POST'});expect(cleanup.status).toBe(200);expect(await cleanup.json()).toBe(true);
});
it.each([Response.json({code:'55P03'},{status:429}),new Response('{"code":"55P03"}',{status:503,headers:{'content-type':'text/html'}}),new Response('{',{status:503,headers:{'content-type':'application/json'}})])('never treats rate limiting, HTML or malformed errors as verified SQL deferrals',async response=>{
    const upstream=vi.fn(async()=>response),fetch=createSupabaseAvailabilityGate(upstream);await fetch('https://database.example');
    expect((await fetch('https://database.example/rpc/release')).status).toBe(503);expect(upstream).toHaveBeenCalledOnce();
});
it('sheds new traffic after an internal request deadline even when its signal is aborted',async()=>{
    const controller=new AbortController(),timeout=Object.assign(Error('Database deadline'),{code:'DATABASE_UNAVAILABLE'});
    const upstream=vi.fn(async()=>{controller.abort(timeout);throw timeout;});const fetch=createSupabaseAvailabilityGate(upstream);
    await expect(fetch('https://database.example',{signal:controller.signal})).rejects.toBe(timeout);
    const later=await Promise.all(Array.from({length:30},()=>fetch('https://database.example')));
    expect(later.every(r=>r.status===503)).toBe(true);expect(upstream).toHaveBeenCalledOnce();
});
it('opens the circuit when a response body fails after successful headers',async()=>{
    let fail!:(e:Error)=>void;const upstream=vi.fn(async()=>new Response(new ReadableStream({start(c){fail=e=>c.error(e);}})));
    const fetch=createSupabaseAvailabilityGate(upstream),response=await fetch('https://database.example');
    const body=expect(response.text()).rejects.toMatchObject({code:'SUPABASE_REQUEST_TIMEOUT'});
    fail(Object.assign(Error('Body timed out'),{code:'SUPABASE_REQUEST_TIMEOUT'}));await body;
    expect((await fetch('https://database.example')).status).toBe(503);expect(upstream).toHaveBeenCalledOnce();
});
it('ignores body failures belonging to older recovered requests',async()=>{
    let oldFail!:(e:Error)=>void;
    const stream=(save:(fail:(e:Error)=>void)=>void)=>new Response(new ReadableStream({start(c){save(e=>c.error(e));}}));
    const upstream=vi.fn().mockResolvedValueOnce(stream(f=>{oldFail=f;})).mockResolvedValueOnce(new Response('',{status:503})).mockImplementation(async()=>new Response('[]'));
    const fetch=createSupabaseAvailabilityGate(upstream),old=await fetch('https://database.example');
    const oldBody=old.text().catch(e=>e);await fetch('https://database.example');await vi.advanceTimersByTimeAsync(2000);
    const probe=await fetch('https://database.example');await probe.text();
    const timeout=Object.assign(Error('timeout'),{code:'SUPABASE_REQUEST_TIMEOUT'});
    oldFail(timeout);await oldBody;expect((await fetch('https://database.example')).status).toBe(200);
});
it('keeps a recovery probe exclusive until its complete body is verified',async()=>{
    let fail!:(e:Error)=>void;
    const upstream=vi.fn().mockResolvedValueOnce(new Response('',{status:503})).mockImplementationOnce(async()=>new Response(new ReadableStream({start(c){fail=e=>c.error(e);}})));
    const fetch=createSupabaseAvailabilityGate(upstream);await fetch('https://database.example');await vi.advanceTimersByTimeAsync(2000);
    const probe=await fetch('https://database.example'),body=probe.text().catch(e=>e);
    expect((await fetch('https://database.example')).status).toBe(503);expect(upstream).toHaveBeenCalledTimes(2);
    fail(Object.assign(Error('Body timeout'),{code:'SUPABASE_REQUEST_TIMEOUT'}));await body;
    expect((await fetch('https://database.example')).status).toBe(503);
});
it('sheds repeated outage traffic, probes once, then restores normal throughput', async () => {
    let resolveProbe!: (response: Response) => void;
    const fetcher = vi.fn().mockResolvedValueOnce(new Response('', { status: 522 }))
        .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveProbe = resolve; }))
        .mockImplementation(async () => new Response('[]'));
    const fetch = createSupabaseAvailabilityGate(fetcher);
    expect((await fetch('https://database.example')).status).toBe(522);
    const shed = await Promise.all(Array.from({ length: 30 }, () => fetch('https://database.example')));
    expect(shed.every(response => response.status === 503)).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000);
    const probe = fetch('https://database.example');
    expect((await fetch('https://database.example')).status).toBe(503);
    expect(fetcher).toHaveBeenCalledTimes(2);
    resolveProbe(new Response('[]')); await (await probe).text();
    const recovered=await fetch('https://database.example');expect(recovered.status).toBe(200);await recovered.text();
    expect(fetcher).toHaveBeenCalledTimes(3);
});
it('backs off repeated failures without replaying writes', async () => {
    const fetcher = vi.fn().mockRejectedValue(Object.assign(new Error('Supabase request timed out'), { code: 'SUPABASE_REQUEST_TIMEOUT' }));
    const fetch = createSupabaseAvailabilityGate(fetcher);
    await expect(fetch('https://database.example', { method: 'POST' })).rejects.toThrow('timed out');
    expect((await fetch('https://database.example')).headers.get('retry-after')).toBe('2');
    await vi.advanceTimersByTimeAsync(2000);
    await expect(fetch('https://database.example')).rejects.toThrow('timed out');
    expect((await fetch('https://database.example')).headers.get('retry-after')).toBe('4');
    expect(fetcher).toHaveBeenCalledTimes(2);
});
it('does not let an older successful request close a newer outage', async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
        .mockResolvedValueOnce(new Response('', { status: 503 }));
    const fetch = createSupabaseAvailabilityGate(fetcher), older = fetch('https://database.example');
    await fetch('https://database.example'); finish(new Response('[]')); await older;
    expect((await fetch('https://database.example')).status).toBe(503);
    expect(fetcher).toHaveBeenCalledTimes(2);
});
it('does not interpret a caller cancellation or invalid credentials as a database outage', async () => {
    const parent = new AbortController();
    const fetcher = vi.fn().mockImplementationOnce(async () => { parent.abort(); throw parent.signal.reason; })
        .mockResolvedValueOnce(new Response('', { status: 401 })).mockResolvedValueOnce(new Response('[]'));
    const fetch = createSupabaseAvailabilityGate(fetcher);
    await expect(fetch('https://database.example', { signal: parent.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect((await fetch('https://database.example')).status).toBe(401);
    expect((await fetch('https://database.example')).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(3);
});
it.each(['response', 'timeout'])('does not reopen a recovered connection for an older %s failure', async kind => {
    let finish!: (response: Response) => void, fail!: (error: Error) => void;
    const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>((resolve, reject) => { finish = resolve; fail = reject; }))
        .mockResolvedValueOnce(new Response('', { status: 503 })).mockImplementation(async () => new Response('[]'));
    const fetch = createSupabaseAvailabilityGate(fetcher), older = fetch('https://database.example');
    const oldResult = older.catch(error => error);
    await fetch('https://database.example');await vi.advanceTimersByTimeAsync(2000);
    const recovered = await fetch('https://database.example');expect(recovered.status).toBe(200);await recovered.text();
    if (kind === 'response') finish(new Response('', { status: 503 }));
    else fail(Object.assign(new Error('Supabase request timed out'), { code: 'SUPABASE_REQUEST_TIMEOUT' }));
    await oldResult;
    expect((await fetch('https://database.example')).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(4);
});
it('backs off once for a failed batch rather than extending the outage for every delayed response', async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
        .mockResolvedValueOnce(new Response('', { status: 503 })).mockImplementation(async () => new Response('[]'));
    const fetch = createSupabaseAvailabilityGate(fetcher), older = fetch('https://database.example');
    await fetch('https://database.example');await vi.advanceTimersByTimeAsync(1500);
    finish(new Response('', { status: 503 }));await older;
    await vi.advanceTimersByTimeAsync(500);
    expect((await fetch('https://database.example')).status).toBe(200);
});
