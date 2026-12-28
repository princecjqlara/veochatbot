import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';

export const ROOT = 'D:/VEO-Production';
export const repo = path.resolve(import.meta.dirname,'../..');
export const PUBLIC_ORIGIN = 'https://veoworkspace2.vercel.app';
export const PROJECT = { projectId:'prj_MhNGqeJvyPmAWBKmJDTHMFFAuvZI', orgId:'team_EJvuebbgtA52UzSioDlEBOTV', projectName:'veoworkspace2' };
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export async function readJson(file) { return JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,'')); }
export async function writeJson(file,value) {
    await fs.mkdir(path.dirname(file),{recursive:true});const temporary=file+'.'+randomUUID()+'.tmp';
    const handle=await fs.open(temporary,'wx',0o600);
    try{await handle.writeFile(JSON.stringify(value,null,2)+'\n');await handle.sync();}finally{await handle.close();}
    try{await fs.rename(temporary,file);}catch(error){await fs.unlink(temporary).catch(()=>{});throw error;}
}
export function matchesSecret(actual, expected) {
    if(typeof actual!=='string'||actual.length>256)return false;
    const a=Buffer.from(actual),b=Buffer.from(expected);return a.length===b.length&&timingSafeEqual(a,b);
}
export function validateConfig(c) {
    if(c.kind!=='veo-laptop-production-v1'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(c.instance||''))throw Error('Production identity required');
    if(c.publicOrigin!==PUBLIC_ORIGIN||c.project?.projectId!==PROJECT.projectId||c.project?.orgId!==PROJECT.orgId)throw Error('Configured production address and Vercel project must match');
    const upstream=new URL(c.appOrigin);
    if(upstream.protocol!=='http:'||upstream.hostname!=='127.0.0.1'||upstream.username||upstream.password||upstream.pathname!=='/'||upstream.search||upstream.hash||!Number(upstream.port))throw Error('Application origin must be one explicit loopback HTTP port');
    if(!Number.isInteger(c.gatewayPort)||c.gatewayPort<1024||c.gatewayPort>65535||String(c.gatewayPort)===upstream.port)throw Error('Distinct gateway port required');
    if(!Array.isArray(c.originSecrets)||c.originSecrets.length<1||c.originSecrets.length>2||c.originSecrets.some(s=>!/^[a-f0-9]{64}$/.test(s)))throw Error('One or two random origin secrets required');
    if(!Number.isInteger(c.maxConnections)||c.maxConnections<1||c.maxConnections>256)throw Error('Bounded gateway connections required');
    return c;
}
export function tunnelOrigin(value) {
    const url=new URL(value);
    if(url.protocol!=='https:'||url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash||!url.hostname.includes('.')
        || /(^|\.)(localhost|local|test|invalid|vercel\.app|trycloudflare\.com)$/.test(url.hostname)||/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname))throw Error('A stable HTTPS tunnel hostname outside Vercel is required');
    return url.origin;
}
export function buildBackendRoutes(c) {
    validateConfig(c);const destination=tunnelOrigin(c.tunnelOrigin);
    const transform=(key,args,env)=>({type:'request.headers',op:'set',target:{key},args,...(env?{env:[env]}:{})});
    return [
        {src:'^/(?:api/local-test|local-test|api/cron)(?:/.*)?$',status:404},
        {src:'^(/api(?:/.*)?)$',dest:destination+'$1',headers:{'Cache-Control':'private, no-store','CDN-Cache-Control':'no-store','Vercel-CDN-Cache-Control':'no-store','x-vercel-enable-rewrite-caching':'0'},
            transforms:[transform('x-veo-origin-secret','$VEO_LAPTOP_ORIGIN_SECRET','VEO_LAPTOP_ORIGIN_SECRET'),
                transform('x-forwarded-host',new URL(c.publicOrigin).host),transform('x-forwarded-proto','https'),
                ...(destination.includes('.ngrok')?[transform('ngrok-skip-browser-warning','true')]:[])]}
    ];
}
/** Prepend backend routes to a real frontend build; never deploy an empty proxy site. */
export function buildEdgeConfig(c,frontend) {
    if(frontend?.version!==3||!Array.isArray(frontend.routes)||frontend.routes.length===0)throw Error('A built Vercel frontend routing configuration is required');
    if(frontend.crons?.length)throw Error('Scheduled backend jobs must run on the laptop');
    if(frontend.routes.some(route=>/^(?:https?:\/\/|\/?api(?:\/|$))/i.test(route.dest||'')||route.middlewarePath))throw Error('Frontend output must not contain backend destinations or authentication middleware');
    return {...frontend,crons:[],routes:[...buildBackendRoutes(c),...frontend.routes]};
}
export async function loadConfig(file=path.join(ROOT,'server.json')) {
    const absolute=path.resolve(file),stat=await fs.lstat(absolute);
    if(!stat.isFile()||stat.isSymbolicLink()||await fs.realpath(absolute)!==absolute)throw Error('Production config must be a real private file');
    return validateConfig(await readJson(absolute));
}
