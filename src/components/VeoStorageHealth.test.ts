import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('next/link', () => ({ default: ({ children, ...props }: any) => createElement('a', props, children) }));
const auth = vi.hoisted(() => ({ id: 'owner', role: 'owner' }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: auth } }) }));
import Health from './VeoStorageHealth';
let view: ReactTestRenderer;
afterEach(async () => { if (view) await act(async () => view.unmount());auth.id='owner';auth.role='owner';vi.unstubAllGlobals();vi.useRealTimers(); });
it('shows live contact shards and only loads the distribution on demand', async () => {
    const summary = { status:'healthy', maintenance_healthy:true, metrics_fresh:true, resource_metrics_fresh:true,
        third_active:true, contact_shards:true, growth:{owner_fresh:true,owner:{database_bytes:235000000}},
        standby_sample:{database_bytes:95000000,disk_available_bytes:1300000000} };
    const call = vi.fn(async (url: string) => Response.json(url.endsWith('/contact-placement')
        ? {second:5200,third:4800,local:0,pinned:210,total:10000,calendar:{second:12010,third:13990,total:26000}} : summary));
    vi.stubGlobal('fetch',call);
    await act(async()=>{view=create(createElement(Health));});
    const text=JSON.stringify(view.toJSON());
    expect(text).toContain('Database 2 · Contact shard');
    expect(text).toContain('Database 3 · Contact shard');
    expect(text).toContain('95.0 MB');
    expect(text).not.toContain('Excluded from active capacity');
    expect(call).toHaveBeenCalledTimes(1);
    await act(async()=>view.root.findAllByType('button')[1].props.onClick());
    expect(call).toHaveBeenLastCalledWith('/api/workspace/contact-placement',expect.objectContaining({cache:'no-store'}));
    for (const label of ['5,200','4,800','10,000','210','12,010','13,990','Refresh contact counts']) expect(JSON.stringify(view.toJSON())).toContain(label);
    await act(async()=>view.root.findAllByType('button')[0].props.onClick());
    expect(call.mock.calls.filter(([url])=>url.endsWith('/contact-placement'))).toHaveLength(1);
});
it('flags a missing active shard sample and refuses mismatched counts',async()=>{
    vi.stubGlobal('fetch',vi.fn(async(url:string)=>Response.json(url.endsWith('/contact-placement')
        ? {second:2,third:2,local:0,total:12,pinned:0}
        : {status:'healthy',third_active:true,contact_shards:true,maintenance_healthy:true,metrics_fresh:true,
            resource_metrics_fresh:true,growth:{owner_fresh:true,owner:{database_bytes:100000000}}})));
    await act(async()=>{view=create(createElement(Health,{compact:true}));});
    expect(JSON.stringify(view.toJSON())).toContain('Database 3 measurements are unavailable');
    await act(async()=>view.root.findAllByType('button')[1].props.onClick());
    expect(JSON.stringify(view.toJSON())).toContain('Contact counts are unavailable');
});
it('does not poll owner-only database health from non-owner sessions', async () => {
    auth.role='manager';
    const fetcher=vi.fn(); vi.stubGlobal('fetch',fetcher);
    await act(async()=>{view=create(createElement(Health));});
    expect(view.toJSON()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
});
it('keeps a healthy compact check quiet and labels expired disk readings as stale', async () => {
    let healthy = true;vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: healthy ? 'healthy' : 'critical', maintenance_healthy: true, metrics_fresh: healthy, resource_metrics_fresh: true, resource_pressure: false, optional_work_paused: !healthy, database_bytes: 89000000, database_budget_bytes: 500000000, disk_size_bytes: 2000000000, disk_available_bytes: healthy ? 1500000000 : 200000000 })));
    await act(async () => { view = create(createElement(Health, { compact: true })); });expect(view.toJSON()).toBeNull();
    healthy = false;await act(async () => view.update(createElement(Health, { compact: false })));
    await act(async () => view.root.findByType('button').props.onClick());
    const text = JSON.stringify(view.toJSON());expect(text).toContain('Storage checks need updating');expect(text).toContain('paused');expect(text).toContain('stale');
    expect(text).not.toContain('200.0 MB');
});
it('flags fresh critical disk readings even when the database itself is small',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({status:'critical',metrics_fresh:true,
        database_bytes:89000000,disk_available_bytes:200000000,optional_work_paused:true})));
    await act(async()=>{view=create(createElement(Health,{compact:true}));});
    const text=JSON.stringify(view.toJSON());
    expect(text).toContain('Database needs attention');
    expect(text).toContain('200.0 MB');
});
it('reports an overdue check separately from storage pressure and hides stale workload values', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
        status:'healthy', database_bytes:336787123, maintenance_healthy:true, metrics_fresh:true,
        resource_metrics_fresh:false, resource_pressure:true, resource_pressure_reasons:['low_memory'],
        resources:{memory_total_bytes:426192896,memory_available_bytes:19000000,load_1m:3,load_5m:2,cpu_count:2},
        optional_work_paused:true, growth:{owner_fresh:false,pause_imports:true},
        history_sample:{database_bytes:237721267,disk_available_bytes:1245171712}
    })));
    await act(async()=>{view=create(createElement(Health));});
    const text=JSON.stringify(view.toJSON());
    for (const label of ['Storage checks need updating','336.8 MB','237.7 MB','Historical imports are paused']) expect(text).toContain(label);
    expect(text).not.toMatch(/Database needs attention|low available memory|Available memory|One-minute load/);
});
it.each([
    {database_bytes:350000000},
    {database_bytes:200000000,history_sample:{database_bytes:230000000,disk_pressure:true}}
])('keeps confirmed capacity warnings visible during missed checks', async sample => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({status:'unknown',metrics_fresh:false,
        growth:{owner_fresh:false,pause_imports:true},...sample})));
    await act(async()=>{view=create(createElement(Health,{compact:true}));});
    const text=JSON.stringify(view.toJSON());
    expect(text).toContain('Database needs attention');
    if (sample.history_sample) expect(text).toContain('Database 2 is low on disk space');
});
it.each([true,false])('shows a compact capacity warning even on healthy Core when owner freshness is %s',async fresh=>{
    const core={remaining_bytes:65000000,full_days:2,stress_daily_bytes:28687258,week_at_risk:true};
    const growth={core,owner_fresh:fresh,pause_imports:true,owner:fresh?{...core,database_bytes:288000000,disk_available_bytes:1200000000}:null};
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({status:'healthy',maintenance_healthy:true,metrics_fresh:true,resource_metrics_fresh:true,growth})));
    await act(async()=>{view=create(createElement(Health,{compact:true}));});
    const text=JSON.stringify(view.toJSON());
    expect(text).toContain('Historical imports are paused');
    expect(text).toContain(fresh?'288.0 MB':'Database 2 measurements are unavailable');
});
it('separates current usage from stress estimates and excludes standby capacity', async () => {
    const core = {full_days:2, stress_daily_bytes:28687258, delta_24h_bytes:2473984, week_at_risk:true, pause_growth:true};
    const growth = {core, owner_fresh:true, pause_imports:true, owner:{...core, full_days:5, database_bytes:237721267, delta_24h_bytes:-50135040}};
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({status:'healthy',maintenance_healthy:true,metrics_fresh:true,
        resource_metrics_fresh:true,database_bytes:336787123,database_budget_bytes:500000000,growth,standby_sample:{database_bytes:11450035}})));
    await act(async()=>{view=create(createElement(Health,{compact:true}));});
    const text=JSON.stringify(view.toJSON());
    for (const label of ['Storage within limits','Busy-day forecast','336.8 MB','237.7 MB','11.5 MB','Excluded from active capacity',
        '28.7 MB','2.5 MB','-50.1 MB','Historical imports are paused','Database 3 · Recovery',
        'Contact directory','Incoming messages still need space on Core']) expect(text).toContain(label);
    expect(text).not.toContain('Database needs attention');
});
it('never presents a stale history estimate as current when a separate live reading succeeds',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({status:'healthy',maintenance_healthy:true,metrics_fresh:true,
        resource_metrics_fresh:true,history_sample:{database_bytes:238000000,disk_available_bytes:1000000000},
        growth:{owner_fresh:false,pause_imports:true,owner:{database_bytes:301000000,stress_daily_bytes:99000000}}})));
    await act(async()=>{view=create(createElement(Health,{compact:true}));});
    const text=JSON.stringify(view.toJSON());
    expect(text).toContain('238.0 MB');
    expect(text).toContain('scheduled check is stale');
    expect(text).toContain('Monitored separately');
    expect(text).not.toMatch(/301\.0 MB|99\.0 MB|Storage within limits/);
});
it('shows memory pressure even when disk and cleanup are healthy', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'healthy', metrics_fresh: true, maintenance_healthy: true,
        resource_metrics_fresh: true, resource_pressure: true, resource_pressure_reasons: ['low_memory'], optional_work_paused: true })));
    await act(async () => { view = create(createElement(Health, { compact: true })); });
    const text = JSON.stringify(view.toJSON());expect(text).toContain('low available memory');expect(text).toContain('resume automatically');
});
it('shows failed monitoring explicitly instead of a healthy storage claim', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'offline' }, { status: 503 })));
    await act(async () => { view = create(createElement(Health, { compact: true })); });expect(view.root.findByProps({ role: 'alert' })).toBeTruthy();
});

it('shares one health request and timer across ten widgets including simultaneous Recheck actions', async () => {
    vi.useFakeTimers();
    const fetcher=vi.fn(async()=>Response.json({status:'critical',database_bytes:580000000}));vi.stubGlobal('fetch',fetcher);
    await act(async()=>{view=create(createElement('div',{},...Array.from({length:10},(_,key)=>createElement(Health,{key}))));});
    expect(fetcher).toHaveBeenCalledOnce();expect(view.root.findAllByType('section')).toHaveLength(10);
    await act(async()=>{view.root.findAllByType('button').forEach(button=>button.props.onClick());});
    expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async()=>{await vi.advanceTimersByTimeAsync(60000);});expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async()=>{await vi.advanceTimersByTimeAsync(120000);});expect(fetcher).toHaveBeenCalledTimes(3);
});

it('does not deliver the previous account response after the session changes', async () => {
    let oldReply!:(value:Response)=>void;
    const fetcher=vi.fn().mockImplementationOnce(()=>new Promise<Response>(resolve=>{oldReply=resolve;}))
        .mockResolvedValue(Response.json({status:'critical',database_bytes:22000000}));vi.stubGlobal('fetch',fetcher);
    await act(async()=>{view=create(createElement(Health));});
    auth.id='different-owner';await act(async()=>view.update(createElement(Health)));
    await act(async()=>{oldReply(Response.json({status:'critical',database_bytes:11000000}));});
    const text=JSON.stringify(view.toJSON());expect(text).toContain('22.0 MB');expect(text).not.toContain('11.0 MB');
});
