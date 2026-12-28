import {expect,it,vi,afterAll} from 'vitest';
import {NextRequest} from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import {middleware} from '../src/middleware';

vi.mock('next-auth/jwt',()=>({getToken:vi.fn(async()=>null)}));
const modules=import.meta.glob('../src/app/api/**/route.ts');
const forwarded=new Set(['/api/facebook/webhook','/api/facebook/partner-webhook','/api/telegram/webhook','/api/workspace/handoff','/api/sales-form']);
const retired=new Set(['/api/cron/campaign-loop','/api/cron/campaign-scheduled','/api/facebook/messages/send',
    '/api/campaigns/[campaignId]/send','/api/pages/[pageId]/contacts/tracked-bulk-message']);
const cron=JSON.parse(fs.readFileSync('scripts/local-cron/jobs.json','utf8')).jobs;
afterAll(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

it('keeps device transfers out of the workspace while retaining server history reads',()=>{
    expect(modules['../src/app/api/workspace/browser-archive/route.ts']).toBeUndefined();
    expect(modules['../src/app/api/workspace/calendar-archive/route.ts']).toBeUndefined();
    expect(modules['../src/app/api/workspace/event-archives/route.ts']).toBeTypeOf('function');
});

it('only forwards video callbacks with signature headers to the body verifier',async()=>{
    vi.stubEnv('VEO_WORKSPACE_ENABLED','true');
    vi.stubEnv('VEO_DATABASE_RECOVERY_MODE','false');
    vi.stubEnv('VEO_LOCAL_TEST','false');
    const url='https://veo.test/api/video/callback';
    const headers={'x-veo-timestamp':'1700000000','x-veo-signature':'a'.repeat(64)};
    expect((await middleware(new NextRequest(url,{method:'POST'}))).status).toBe(401);
    const signed=new NextRequest(url,{method:'POST',headers,body:'{}'});
    expect((await middleware(signed)).headers.get('x-middleware-next')).toBe('1');
    expect(signed.bodyUsed).toBe(false);
    const {POST}=await modules['../src/app/api/video/callback/route.ts']();
    expect((await POST(signed)).status).toBe(401);
});

it.each(['browser', 'calendar'])('stops old %s archive retries without reading the upload',async kind=>{
    vi.stubEnv('VEO_WORKSPACE_ENABLED','true');
    vi.stubEnv('VEO_DATABASE_RECOVERY_MODE','false');
    const url = 'https://veo.test/api/workspace/'+kind+'-archive';
    const request = new NextRequest(url,{method:'POST',headers:{'X-Veo-Archive':'1'},body:'unused'});
    const response = await middleware(request);
    expect(request.bodyUsed).toBe(false);
    expect(response.status).toBe(200);
    expect(response.headers.has('x-middleware-next')).toBe(false);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({skipped:'disabled'});
    expect((await middleware(new NextRequest(url,{method:'POST'}))).status).toBe(401);
    expect((await middleware(new NextRequest(url,{headers:{'X-Veo-Archive':'1'}}))).status).toBe(401);
});

it('loads every API module and checks middleware policy for every declared method offline',async()=>{
    const expected=fs.readdirSync('src/app/api',{recursive:true}).map(p=>p.split(path.sep).join('/'))
        .filter(p=>p.endsWith('/route.ts')).map(p=>'../src/app/api/'+p);
    expect(Object.keys(modules).sort()).toEqual(expected.sort());
    vi.stubEnv('VEO_WORKSPACE_ENABLED','true');
    for(const key of ['VEO_LOCAL_BACKEND','VEO_LOCAL_TEST','VEO_DATABASE_RECOVERY_MODE'])vi.stubEnv(key,'false');
    vi.stubEnv('VEO_BACKGROUND_PAUSED_UNTIL','');
    vi.stubEnv('CRON_SECRET','fixture');
    const network=vi.fn(async()=>{throw Error('Network disabled in API inventory');});
    vi.stubGlobal('fetch',network);
    const coverage=[];
    for(const [file,load] of Object.entries(modules)){
        const route=file.slice('../src/app'.length,-'/route.ts'.length);
        const handlers=await load();
        const methods=Object.keys(handlers).filter(m=>/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(m));
        expect(methods.length,route).toBeGreaterThan(0);
        if(cron.some(j=>j.path===route))expect(methods,route).toContain('GET');
        for(const method of methods){
            expect(typeof handlers[method],route).toBe('function');
            const url='https://veo.test'+route.replace(/\[[^\]]+\]/g,'fixture');
            const response=await middleware(new NextRequest(url,{method}));
            const status=retired.has(route)||(route==='/api/campaigns'&&method!=='GET') ? 410 :
                route.startsWith('/api/cron/') ? 401 :
                route.startsWith('/api/auth/')||forwarded.has(route) ? 200 :
                /^\/api\/(test-|check-oauth)/.test(route) ? 404 :
                route!=='/api/workspace/contacts/sync'&&/\/(sync|refresh-evidence|profile\/finance)$/.test(route) ? 410 : 401;
            expect(response.status,method+' '+route).toBe(status);
            expect(response.headers.has('x-middleware-next'),route).toBe(status===200);
            if(route.startsWith('/api/cron/') && status===401){
                const signed=await middleware(new NextRequest(url,{method,headers:{authorization:'Bearer fixture'}}));
                expect(signed.headers.get('x-middleware-next'),route).toBe('1');
            }
            coverage.push({route,method,anonymousMiddlewareStatus:status,
                adjacentTest:fs.existsSync(file.slice(3).replace('/route.ts','/route.test.ts'))});
        }
    }
    expect(network).not.toHaveBeenCalled();
    if(process.env.VEO_WRITE_AUDIT_REPORT==='true')fs.writeFileSync('.next/api-boundaries.json',JSON.stringify(coverage,null,2));
},60000);
