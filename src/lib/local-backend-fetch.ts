export const localProductionEnabled = () => process.env.VEO_LOCAL_BACKEND === 'true';
export function localEndpoints() {
    return localProductionEnabled()
        ? { restOrigin:'http://127.0.0.1:54341', serviceOrigin:'http://127.0.0.1:54342', appOrigin:'http://127.0.0.1:3220', publicOrigin:'https://veoworkspace2.vercel.app', prefix:'/api/local-backend' }
        : { restOrigin:'http://127.0.0.1:54331', serviceOrigin:'http://127.0.0.1:54332', appOrigin:'http://127.0.0.1:3210', publicOrigin:'http://127.0.0.1:3210', prefix:'/api/local-test' };
}
export function localIdentity() {
    const instance = process.env.VEO_LOCAL_INSTANCE;
    const test = process.env.VEO_LOCAL_TEST === 'true', production = localProductionEnabled();
    if (test === production || (test && process.env.VEO_LOCAL_EGRESS_GUARD !== 'active')
        || (production && process.env.VEO_LOCAL_KIND !== 'veo-local-production-v1') || !/^[a-f0-9-]{36}$/.test(instance || '')
        || !process.env.VEO_LOCAL_JWT_SECRET || !process.env.VEO_LOCAL_CONTROL_SECRET)
        throw new Error('Verified local backend identity required');
    return instance!;
}
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
async function serviceToken() {
    const instance = localIdentity(), encoder = new TextEncoder();
    const encode = (value: unknown) => base64(encoder.encode(JSON.stringify(value)));
    const content = encode({ alg:'HS256', typ:'JWT' }) + '.' + encode({ role:'service_role', instance, exp:Math.floor(Date.now()/1000)+60 });
    const key = await crypto.subtle.importKey('raw',encoder.encode(process.env.VEO_LOCAL_JWT_SECRET!),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    return content + '.' + base64(new Uint8Array(await crypto.subtle.sign('HMAC',key,encoder.encode(content))));
}
/** The only local database/storage transport, usable in Node and middleware. */
export async function localBackendFetch(input: RequestInfo | URL, init?: RequestInit) {
    const instance = localIdentity();
    const { restOrigin, serviceOrigin, appOrigin, publicOrigin, prefix } = localEndpoints();
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.username || url.password || url.hash) throw new Error('Unexpected local backend URL credentials');
    if (![restOrigin, appOrigin, publicOrigin].includes(url.origin)) throw new Error('Local adapter rejected an unexpected backend origin');
    if (url.origin !== restOrigin) {
        if (!url.pathname.startsWith(prefix + '/')) throw new Error('Unexpected local backend path');
        url.pathname = url.pathname.slice(prefix.length);
    }
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    headers.delete('apikey');headers.set('x-veo-local-instance',instance);
    if (url.pathname.startsWith('/rest/v1/')) {
        url.protocol = 'http:';url.host = new URL(restOrigin).host;url.pathname = url.pathname.slice('/rest/v1'.length);
        headers.set('authorization','Bearer '+await serviceToken());
    } else if (url.pathname.startsWith('/storage/v1/')) {
        url.protocol = 'http:';url.host = new URL(serviceOrigin).host;headers.delete('authorization');headers.set('x-pilot-control',process.env.VEO_LOCAL_CONTROL_SECRET!);
    } else throw new Error('Unsupported local backend operation');
    return fetch(url,{...init,headers,cache:'no-store'});
}
