import { expect, it, vi } from 'vitest';
import { conversationQueue } from '../veo-conversation-router';

const event={p_key:'a',p_fb_page:'111',p_at:'2026-01-01T00:00:00Z',p_payload:{}};
const pointer={seq:'1',key:'a',owner:'first',tenant:'tenant',page:'page',peer:'peer',digest:'digest'};
function fixture() {
    const ops={
        supports:()=>true, reserve:vi.fn(), publish:vi.fn().mockResolvedValue(1),
        resolve:vi.fn().mockResolvedValue([{seq:'1',event}]), pending:vi.fn(), claim:vi.fn(),
        validate:vi.fn().mockResolvedValue(true),finish:vi.fn().mockResolvedValue(true)
    };
    return {ops,queue:conversationQueue(ops)};
}

it('refuses duplicate or unrelated reservations before any destination write',async()=>{
    const {ops,queue}=fixture();
    for (const rows of [[pointer,{...pointer,owner:'second',seq:'2'}],[{...pointer,key:'unknown'}]]) {
        ops.reserve.mockResolvedValueOnce(rows);
        await expect(queue.persist([event],new AbortController().signal)).rejects.toThrow('reservations');
    }
    expect(ops.resolve).not.toHaveBeenCalled();
});

it('never forwards an embedded body from a recovery or lease response',async()=>{
    const {ops,queue}=fixture();
    ops.pending.mockResolvedValue([{...pointer,event}]);
    ops.claim.mockResolvedValue([{...pointer,event,attempt:1}]);
    expect((await queue.reconcile('first')).recovered).toBe(1);
    expect((await queue.drain('first',vi.fn())).processed).toBe(1);
    expect(ops.resolve.mock.calls).toEqual([['first',[pointer]],['first',[pointer]]]);
});

it('refuses a lease from a different owner before resolving it',async()=>{
    const {ops,queue}=fixture();
    ops.claim.mockResolvedValue([{...pointer,owner:'second',attempt:1}]);
    await expect(queue.drain('first',vi.fn())).rejects.toThrow('owner mismatch');
    expect(ops.resolve).not.toHaveBeenCalled();
});
