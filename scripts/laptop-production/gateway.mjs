import http from 'node:http';
import { Transform } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig,validateConfig,matchesSecret } from './config.mjs';

const hopHeaders=['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade'];
const privateHeaders=['x-veo-origin-secret','x-pilot-control','x-veo-local-instance','x-veo-backend-secret','cf-access-client-secret','cf-access-client-id'];
const MAX_BYTES=64*1024**2;
function cleanHeaders(headers) {
    const output={...headers};for(const key of [...hopHeaders,...String(headers.connection||'').toLowerCase().split(',').map(s=>s.trim())])delete output[key];return output;
}
function requestPath(raw) {
    if(typeof raw!=='string'||!raw.startsWith('/')||raw.startsWith('//')||raw.length>16384||/[\\\x00-\x20]/.test(raw))throw Object.assign(Error('Invalid request'),{status:400});
    const pathname=raw.split('?')[0];let decoded;
    try{decoded=decodeURIComponent(pathname);}catch{throw Object.assign(Error('Invalid request'),{status:400});}
    // Avoid ambiguity between this gateway, the tunnel, Vercel and Next's router.
    if(/[\\\x00-\x1f%]/.test(decoded)||/%2f|%5c/i.test(pathname)||decoded.split('/').some(p=>p==='.'||p==='..'))throw Object.assign(Error('Invalid request'),{status:400});
    if(/^\/(?:api\/local-test|local-test|api\/cron)(?:\/|$)/i.test(decoded))throw Object.assign(Error('Unavailable'),{status:404});
    return raw;
}
/** Fixed loopback upstream, no credential/body logging, no write retries. */
export function createGateway(config) {
    const c=validateConfig(config),app=new URL(c.appOrigin),canonical=new URL(c.publicOrigin);
    const agent=new http.Agent({keepAlive:true,maxSockets:c.maxConnections,maxFreeSockets:4});
    const active=new Set();
    const server=http.createServer((req,res)=>{
        let outgoing,incoming,deadline,finished=false;
        const finish=()=>{if(finished)return;finished=true;clearTimeout(deadline);active.delete(res);};
        const fail=(status=503,message='Backend temporarily unavailable')=>{
            if(res.writableEnded||res.destroyed)return;
            if(res.headersSent){res.destroy();return;}
            res.writeHead(status,{'content-type':'application/json','cache-control':'private, no-store','retry-after':'10','x-content-type-options':'nosniff'});
            res.end(JSON.stringify({error:message,retryable:status===503}));
        };
        try{
            if(!c.originSecrets.some(secret=>matchesSecret(req.headers['x-veo-origin-secret'],secret))){fail(403,'Forbidden');return;}
            if(!['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'].includes(req.method)){fail(405,'Method unavailable');return;}
            const requestUrl=requestPath(req.url);
            if(active.size>=c.maxConnections){fail();return;}
            const declared=req.headers['content-length'];
            if(declared!==undefined&&(!/^\d+$/.test(declared)||Number(declared)>MAX_BYTES)){fail(413,'File too large');req.resume();return;}
            const headers=cleanHeaders(req.headers);for(const key of privateHeaders)delete headers[key];
            // Neither client-supplied proxy metadata nor origin credentials reach application code.
            for(const key of Object.keys(headers))if(/^x-forwarded-|^x-original-|^x-middleware-|^x-invoke-|^x-nextjs-|^x-vercel-|^cf-connecting-ip$|^forwarded$|^x-real-ip$/.test(key))delete headers[key];
            headers.host=canonical.host;headers['x-forwarded-host']=canonical.host;headers['x-forwarded-proto']='https';
            // Preserve Origin, cookies, Authorization, raw request bytes and query strings.
            active.add(res);res.on('close',()=>{finish();outgoing?.destroy();incoming?.destroy();});
            deadline=setTimeout(()=>{fail();outgoing?.destroy();incoming?.destroy();},110000);deadline.unref();
            outgoing=http.request({hostname:'127.0.0.1',port:Number(app.port),path:requestUrl,method:req.method,headers,agent},upstream=>{
                incoming=upstream;
                const responseHeaders=cleanHeaders(upstream.headers);for(const key of privateHeaders)delete responseHeaders[key];
                responseHeaders['cache-control']='private, no-store';responseHeaders['cdn-cache-control']='no-store';responseHeaders['vercel-cdn-cache-control']='no-store';
                responseHeaders['x-content-type-options']='nosniff';
                const location=responseHeaders.location;
                if(location){try{const target=new URL(location,c.publicOrigin);if(target.origin===app.origin){responseHeaders.location=new URL(target.pathname+target.search+target.hash,c.publicOrigin).href;}}catch{}}
                // Secure cookies remain secure; an upstream may not set a tunnel/loopback Domain.
                if(responseHeaders['set-cookie']?.some(value=>/;\s*domain\s*=/i.test(value)&&!new RegExp(';\\s*domain\\s*=\\.?'+canonical.hostname.replace(/\./g,'\\.')+'(?:;|$)','i').test(value))){upstream.destroy();fail();return;}
                res.writeHead(upstream.statusCode||502,responseHeaders);res.flushHeaders();
                upstream.on('error',()=>fail());upstream.on('end',finish);upstream.pipe(res);
            });
            outgoing.on('error',()=>fail());req.on('aborted',()=>outgoing.destroy());req.on('error',()=>outgoing.destroy());
            let bytes=0;
            const bounded=new Transform({transform(chunk,_encoding,callback){bytes+=chunk.length;if(bytes>MAX_BYTES){fail(413,'File too large');callback(Error('Request exceeds limit'));return;}callback(null,chunk);}});
            bounded.on('error',()=>{outgoing.destroy();req.resume();});req.pipe(bounded).pipe(outgoing);
        }catch(error){fail(error.status||503,error.status?error.message:undefined);}
    });
    server.headersTimeout=15000;server.requestTimeout=120000;server.keepAliveTimeout=5000;server.maxHeadersCount=100;
    server.on('upgrade',(_req,socket)=>{socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');});
    server.on('close',()=>{agent.destroy();for(const response of active)response.destroy();});
    return server;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    const c=await loadConfig(process.argv[2]);
    if(c.phase!=='staging'&&c.phase!=='production')throw Error('Gateway requires an explicitly staged or production server config');
    const server=createGateway(c);server.listen(c.gatewayPort,'127.0.0.1',()=>console.log('Protected laptop gateway listening on loopback port '+c.gatewayPort));
    for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{server.close();server.closeAllConnections();});
}
