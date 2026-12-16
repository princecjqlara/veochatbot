import {createHash} from 'node:crypto';
import {NextRequest} from 'next/server';
import {afterEach,expect,it,vi} from 'vitest';
import {PUT as pilot} from '../../app/api/local-test/storage/v1/[...path]/route';
import {PUT as laptop} from '../../app/api/local-backend/storage/v1/[...path]/route';

afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
for(const [flag,route] of [['VEO_LOCAL_TEST',pilot],['VEO_LOCAL_BACKEND',laptop]] as const){
    it(flag+' never forwards a truncated, overlong, oversized or corrupt signed upload',async()=>{
        vi.stubEnv(flag,'true');
        const forward=vi.fn(async (_url:unknown,_init:RequestInit)=>new Response('ok'));
        vi.stubGlobal('fetch',forward);
        const send=(size?:string,hash?:string)=>route(new NextRequest('http://127.0.0.1/?token=fixture',{
            method:'PUT',body:'abc',headers:{...(size?{'content-length':size}:{}),...(hash?{'x-content-sha256':hash}:{})}
        }),{params:Promise.resolve({path:['object','upload','sign','bucket','file']})});
        expect((await send()).status).toBe(411);
        for(const size of ['0','2','4','-1','invalid'])expect((await send(size)).status).toBe(400);
        expect((await send(String(64*1024**2+1))).status).toBe(413);
        expect((await send('3','wrong')).status).toBe(400);
        expect(forward).not.toHaveBeenCalled();
        expect((await send('3',createHash('sha256').update('abc').digest('hex'))).status).toBe(200);
        expect(forward).toHaveBeenCalledTimes(1);
        expect(forward.mock.calls[0][1].body).toEqual(new TextEncoder().encode('abc'));
    });
}
