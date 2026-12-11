import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ drain: vi.fn(), wait: vi.fn() }));
vi.mock('@vercel/functions', () => ({ waitUntil: m.wait }));
vi.mock('../veo-events', () => ({ processWorkspaceEvents: m.drain }));
import { wakeWorkspaceEvents } from '../veo-event-wake';
beforeEach(() => { vi.stubEnv('VEO_WORKSPACE_ENABLED','true');vi.stubEnv('VEO_WEBHOOK_WAKE_ENABLED','true');m.drain.mockReset().mockResolvedValue(0);m.wait.mockReset(); });
afterEach(async () => { await Promise.all(m.wait.mock.calls.map(([p])=>p));vi.unstubAllEnvs();vi.restoreAllMocks(); });
it('coalesces an arriving burst into one leased drain and retains the task after acknowledgment',async()=>{
    const handler=vi.fn();for(let n=0;n<20;n++)wakeWorkspaceEvents(handler,'https://veo.test');
    await Promise.all(m.wait.mock.calls.map(([p])=>p));
    expect(m.drain).toHaveBeenCalledOnce();expect(m.drain).toHaveBeenCalledWith(handler,'https://veo.test',expect.any(Number),{maxEvents:200});
    expect(m.wait.mock.calls.every(([p])=>p===m.wait.mock.calls[0][0])).toBe(true);
});
it('drains again when an event arrives while the first drain is finishing',async()=>{
    let finish!:(n:number)=>void;m.drain.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    wakeWorkspaceEvents(vi.fn(),'https://veo.test');await Promise.resolve();
    wakeWorkspaceEvents(vi.fn(),'https://veo.test');finish(1);
    await Promise.all(m.wait.mock.calls.map(([p])=>p));expect(m.drain).toHaveBeenCalledTimes(2);
});
it('retains failures for scheduled recovery and permits a later wake',async()=>{
    vi.spyOn(console,'warn').mockImplementation(()=>{});m.drain.mockRejectedValueOnce(Error('capacity'));
    wakeWorkspaceEvents(vi.fn(),'https://veo.test');await m.wait.mock.calls[0][0];
    wakeWorkspaceEvents(vi.fn(),'https://veo.test');await m.wait.mock.calls[1][0];expect(m.drain).toHaveBeenCalledTimes(2);
});
it('does not start a worker when disabled or outside workspace mode',()=>{
    vi.stubEnv('VEO_WEBHOOK_WAKE_ENABLED','false');wakeWorkspaceEvents(vi.fn(),'https://veo.test');
    vi.stubEnv('VEO_WEBHOOK_WAKE_ENABLED','true');vi.stubEnv('VEO_WORKSPACE_ENABLED','false');wakeWorkspaceEvents(vi.fn(),'https://veo.test');
    expect(m.drain).not.toHaveBeenCalled();expect(m.wait).not.toHaveBeenCalled();
});
