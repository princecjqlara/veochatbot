import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import http from 'node:http';
import { randomBytes,randomUUID } from 'node:crypto';
import { createGateway } from './gateway.mjs';
import { PUBLIC_ORIGIN,PROJECT,buildBackendRoutes,buildEdgeConfig,validateConfig,tunnelOrigin,sha256 } from './config.mjs';

const secret=randomBytes(32).toString('hex'),previousSecret=randomBytes(32).toString('hex');
let upstream,gateway,base,c,calls=0,sseClosed=false;
const start=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
async function stop(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
async function raw(url,options){return new Promise((resolve,reject)=>{const req=http.request(url,options,res=>{const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));});req.on('error',reject);req.end();});}
beforeAll(async()=>{
    upstream=http.createServer(async(req,res)=>{
        calls++;
        if(req.url==='/stream'){
            res.writeHead(200,{'content-type':'text/event-stream','cache-control':'public, max-age=3600'});res.write('event: refresh\ndata: {"refresh":true}\n\n');
            res.on('close',()=>{sseClosed=true;});return;
        }
        if(req.url==='/broken'){req.socket.destroy();return;}
        if(req.url==='/redirect'){res.writeHead(302,{location:c.appOrigin+'/dashboard?tab=a'});res.end();return;}
        if(req.url==='/bad-cookie'){res.writeHead(200,{'set-cookie':['session=x; Domain=upstream.invalid; Secure; HttpOnly']});res.end('bad');return;}
        if(req.url==='/cookies'){res.writeHead(200,{'set-cookie':['session=one; Secure; HttpOnly; SameSite=Lax','csrf=two; Secure; HttpOnly'], 'cache-control':'public, max-age=600'});res.end('ok');return;}
        const chunks=[];for await(const chunk of req)chunks.push(chunk);
        res.writeHead(200,{'content-type':'application/json','cache-control':'public, max-age=600','x-veo-origin-secret':'should-be-stripped'});
        res.end(JSON.stringify({headers:req.headers,path:req.url,method:req.method,bytes:Buffer.concat(chunks).length,body_sha256:sha256(Buffer.concat(chunks))}));
    });
    const appPort=await start(upstream);
    c={kind:'veo-laptop-production-v1',instance:randomUUID(),phase:'staging',publicOrigin:PUBLIC_ORIGIN,project:PROJECT,
        appOrigin:'http://127.0.0.1:'+appPort,gatewayPort:3221,maxConnections:8,originSecrets:[secret,previousSecret],tunnelOrigin:'https://veo-backend.example.com'};
    gateway=createGateway(c);base='http://127.0.0.1:'+await start(gateway);
});
afterAll(async()=>{await stop(gateway);await stop(upstream);});
const request=(endpoint,init={})=>fetch(base+endpoint,{...init,headers:{'x-veo-origin-secret':secret,...init.headers}});

describe('production laptop origin gateway',()=>{
    it('denies missing, incorrect or duplicated proxy secrets before touching the application',async()=>{
        const before=calls;expect((await fetch(base+'/')).status).toBe(403);expect((await request('/',{headers:{'x-veo-origin-secret':'wrong'}})).status).toBe(403);
        expect((await request('/',{headers:{'x-veo-origin-secret':secret+', '+secret}})).status).toBe(403);expect(calls).toBe(before);
    });
    it('allows the previous secret during rotation without returning it to the caller',async()=>{
        const response=await request('/',{headers:{'x-veo-origin-secret':previousSecret}});expect(response.status).toBe(200);expect(response.headers.has('x-veo-origin-secret')).toBe(false);expect(await response.text()).not.toContain(previousSecret);
    });
    it('preserves signed webhook bytes, auth, query parameters and session cookies',async()=>{
        const body=Buffer.from('{"entry":[{"text":"café 😄"}]}\n'),signature='sha256='+sha256(body);
        const response=await request('/api/facebook/webhook?hub.challenge=a%2Fb&tag=one&tag=two',{method:'POST',headers:{authorization:'Bearer job-or-user-token',cookie:'session=private; csrf=token','x-hub-signature-256':signature,'content-type':'application/json'},body});
        const result=await response.json();expect(result.path).toBe('/api/facebook/webhook?hub.challenge=a%2Fb&tag=one&tag=two');expect(result.body_sha256).toBe(sha256(body));expect(result.headers.cookie).toBe('session=private; csrf=token');expect(result.headers.authorization).toBe('Bearer job-or-user-token');expect(result.headers['x-hub-signature-256']).toBe(signature);
    });
    it('strips private credentials and forged middleware headers, and fixes the public host',async()=>{
        const response=await request('/api/workspace/contacts',{headers:{'x-pilot-control':'attack','x-veo-local-instance':'attack','x-forwarded-host':'attacker.invalid','x-forwarded-proto':'http','x-forwarded-for':'1.2.3.4',forwarded:'host=evil','x-middleware-subrequest':'middleware','x-invoke-path':'/admin'}});
        const result=await response.json();expect(result.headers.host).toBe('veoworkspace2.vercel.app');expect(result.headers['x-forwarded-host']).toBe('veoworkspace2.vercel.app');expect(result.headers['x-forwarded-proto']).toBe('https');
        for(const name of ['x-veo-origin-secret','x-pilot-control','x-veo-local-instance','x-forwarded-for','forwarded','x-middleware-subrequest','x-invoke-path'])expect(result.headers[name]).toBeUndefined();
    });
    it('does not cache authenticated responses and preserves both secure cookies',async()=>{
        const response=await request('/cookies');expect(response.headers.get('cache-control')).toBe('private, no-store');expect(response.headers.get('cdn-cache-control')).toBe('no-store');expect(response.headers.getSetCookie()).toHaveLength(2);expect(response.headers.getSetCookie()[0]).toContain('Secure');
    });
    it('prevents upstream cookies for another domain and keeps redirects on the public address',async()=>{
        expect((await request('/bad-cookie')).status).toBe(503);const response=await request('/redirect',{redirect:'manual'});expect(response.headers.get('location')).toBe(PUBLIC_ORIGIN+'/dashboard?tab=a');
    });
    it('blocks local test and cron entry points, including encoded bypasses',async()=>{
        const before=calls;
        for(const endpoint of ['/api/local-test/demo','/local-test','/api/cron/chatbot','/%61pi/local-test/events'])expect((await request(endpoint)).status).toBe(404);
        for(const endpoint of ['/api%2flocal-test/demo','/%2561pi/local-test/demo','//evil.invalid/path'])expect((await raw(base,{path:endpoint,headers:{'x-veo-origin-secret':secret}})).status).toBe(400);
        expect(calls).toBe(before);
    });
    it('streams refresh events immediately and cancels the upstream on disconnect',async()=>{
        const controller=new AbortController(),response=await request('/stream',{signal:controller.signal}),reader=response.body.getReader();expect(response.headers.get('content-type')).toBe('text/event-stream');
        expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: refresh');controller.abort();await reader.cancel().catch(()=>{});
        for(let i=0;i<20&&!sseClosed;i++)await new Promise(resolve=>setTimeout(resolve,10));expect(sseClosed).toBe(true);
    });
    it('supports media larger than Vercel function bodies without buffering it as JSON',async()=>{
        const body=Buffer.alloc(5*1024**2,9),response=await request('/upload',{method:'PUT',headers:{'content-type':'application/octet-stream'},body});const result=await response.json();expect(result.bytes).toBe(body.length);expect(result.body_sha256).toBe(sha256(body));
    });
    it('returns unavailable on connection failure without retrying a write',async()=>{
        const before=calls,response=await request('/broken',{method:'POST',body:'write'});expect(response.status).toBe(503);expect(calls).toBe(before+1);expect((await response.json()).retryable).toBe(true);
    });
    it('rejects oversized declared requests without forwarding them',async()=>{
        const before=calls,result=await raw(base,{method:'POST',path:'/upload',headers:{'x-veo-origin-secret':secret,'content-length':String(64*1024**2+1)}});expect(result.status).toBe(413);expect(calls).toBe(before);
    });
});
describe('Vercel routing artifact',()=>{
    it('routes backend requests with an environment-backed secret while retaining the Vercel frontend',()=>{
        const frontend={version:3,routes:[{handle:'filesystem'},{src:'^/dashboard/contacts/([^/]+)$',dest:'/dashboard/contacts/[contactId]'}],overrides:{'index.html':{path:''}}};
        const output=buildEdgeConfig(c,frontend),route=output.routes[1];expect(output.crons).toEqual([]);expect(route.dest).toBe('https://veo-backend.example.com$1');
        expect(route.transforms[0]).toEqual({type:'request.headers',op:'set',target:{key:'x-veo-origin-secret'},args:'$VEO_LAPTOP_ORIGIN_SECRET',env:['VEO_LAPTOP_ORIGIN_SECRET']});
        expect(output.routes.slice(2)).toEqual(frontend.routes);expect(output.overrides).toEqual(frontend.overrides);
        const matches=path=>buildBackendRoutes(c).some(route=>new RegExp(route.src).test(path));
        for(const path of ['/api/auth/session','/api/facebook/webhook','/api/local-backend/events','/api/local-backend/storage/v1/object/signed'])expect(matches(path)).toBe(true);
        for(const path of ['/','/dashboard','/dashboard/contacts/123','/_next/static/app.js','/favicon.ico','/vintage'])expect(matches(path)).toBe(false);
        expect(JSON.stringify(output)).not.toContain(secret);expect(()=>validateConfig({...c,publicOrigin:'https://another.vercel.app'})).toThrow();
    });
    it('refuses a standalone proxy, backend output, or cloud cron schedule as frontend output',()=>{
        expect(()=>buildEdgeConfig(c)).toThrow('built Vercel frontend');
        for(const frontend of [{version:3,routes:[]},{version:3,routes:[{src:'/api/(.*)',dest:'/api/$1'}]},
            {version:3,routes:[{src:'/(.*)',dest:'https://backend.example.com/$1'}]},
            {version:3,routes:[{middlewarePath:'middleware'}]},
            {version:3,routes:[{handle:'filesystem'}],crons:[{path:'/api/cron/job',schedule:'* * * * *'}]}])expect(()=>buildEdgeConfig(c,frontend)).toThrow();
    });
    it('refuses test tunnels, insecure origins, routing loops and upstream credentials',()=>{
        for(const value of ['http://origin.example.com','https://temp.trycloudflare.com','https://veoworkspace2.vercel.app','https://u:p@origin.example.com','https://origin.example.com/path','https://127.0.0.1'])expect(()=>tunnelOrigin(value)).toThrow();
        expect(()=>validateConfig({...c,appOrigin:'http://production.example.com:3220'})).toThrow();
    });
});
