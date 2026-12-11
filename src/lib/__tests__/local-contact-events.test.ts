import { afterEach, describe, expect, it, vi } from 'vitest';
import { subscribeLocalContactUpdates } from '../local-contact-events';
class FakeEvents {
    static instances: FakeEvents[] = [];
    onopen: (()=>void) | null = null;
    onerror: (()=>void) | null = null;
    closed = false;
    listener: (()=>void) | null = null;
    constructor(public url: string) { FakeEvents.instances.push(this); }
    addEventListener(_name: string, callback: ()=>void) { this.listener = callback; }
    close() { this.closed = true; }
}
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.restoreAllMocks();FakeEvents.instances=[];});
describe('local contacts live updates',()=>{
    it('coalesces invalidations, refreshes on reconnect, and cleans up all timers',()=>{
        vi.useFakeTimers();vi.spyOn(Math,'random').mockReturnValue(0);
        vi.stubGlobal('EventSource',FakeEvents);vi.stubGlobal('document',{hidden:false,addEventListener:vi.fn(),removeEventListener:vi.fn()});
        const refresh=vi.fn(),stop=subscribeLocalContactUpdates('page-a',refresh),first=FakeEvents.instances[0];
        expect(first.url).toBe('/api/local-test/events?page_id=page-a');first.onopen?.();first.listener?.();first.listener?.();vi.advanceTimersByTime(250);expect(refresh).toHaveBeenCalledTimes(1);
        first.onerror?.();expect(first.closed).toBe(true);vi.advanceTimersByTime(250);expect(refresh).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(750);expect(FakeEvents.instances).toHaveLength(2);FakeEvents.instances[1].onopen?.();vi.advanceTimersByTime(250);expect(refresh).toHaveBeenCalledTimes(3);
        stop();expect(FakeEvents.instances[1].closed).toBe(true);expect(vi.getTimerCount()).toBe(0);
    });
    it('keeps bounded reconnects and periodically refreshes after missed notifications',()=>{
        vi.useFakeTimers();vi.spyOn(Math,'random').mockReturnValue(0);vi.stubGlobal('EventSource',FakeEvents);
        vi.stubGlobal('document',{hidden:false,addEventListener:vi.fn(),removeEventListener:vi.fn()});
        const refresh=vi.fn(),stop=subscribeLocalContactUpdates('page-a',refresh);
        for(let i=0;i<8;i++){FakeEvents.instances.at(-1)?.onerror?.();vi.advanceTimersByTime(Math.min(30000,1000*2**Math.min(i,5)));}
        expect(refresh.mock.calls.length).toBeGreaterThan(0);expect(FakeEvents.instances).toHaveLength(9);stop();expect(vi.getTimerCount()).toBe(0);
    });
    it('uses a five-minute fallback and does not reload hidden screens',()=>{
        vi.useFakeTimers();vi.stubGlobal('EventSource',FakeEvents);
        const page={hidden:false,addEventListener:vi.fn(),removeEventListener:vi.fn()};vi.stubGlobal('document',page);
        const refresh=vi.fn(),stop=subscribeLocalContactUpdates('page-a',refresh);
        vi.advanceTimersByTime(30000);expect(refresh).not.toHaveBeenCalled();
        vi.advanceTimersByTime(270250);expect(refresh).toHaveBeenCalledOnce();
        page.hidden=true;vi.advanceTimersByTime(300000);expect(refresh).toHaveBeenCalledOnce();stop();expect(vi.getTimerCount()).toBe(0);
    });
});
