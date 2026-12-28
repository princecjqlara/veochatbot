import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalServerClient, localBackendFetch } from '../local-backend';
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
function identity() {
    vi.stubEnv('VEO_LOCAL_TEST','true');vi.stubEnv('VEO_LOCAL_EGRESS_GUARD','active');vi.stubEnv('VEO_LOCAL_INSTANCE','11111111-1111-4111-8111-111111111111');
    vi.stubEnv('VEO_LOCAL_JWT_SECRET','test-secret-at-least-thirty-two-characters');vi.stubEnv('VEO_LOCAL_CONTROL_SECRET','private-control-secret');
}
describe('local backend adapter',()=>{
    it('requires the explicit local identity and process guard',()=>{expect(()=>createLocalServerClient()).toThrow();identity();vi.stubEnv('VEO_LOCAL_EGRESS_GUARD','');expect(()=>createLocalServerClient()).toThrow();});
    it('restricts database requests to the private loopback service and keeps RPC results intact',async()=>{
        identity();const fetcher=vi.fn(async()=>Response.json({saved:true}));vi.stubGlobal('fetch',fetcher);
        await expect(localBackendFetch('https://production.supabase.co/rest/v1/contacts')).rejects.toThrow('unexpected backend origin');expect(fetcher).not.toHaveBeenCalled();
        const result=await createLocalServerClient().rpc('veo_action',{p_actor:'actor',p_action:'test',p_data:{a:1}});expect(result.error).toBeNull();expect(result.data).toEqual({saved:true});
        const [url,init]=fetcher.mock.calls[0] as unknown as [URL,RequestInit];expect(url.href).toBe('http://127.0.0.1:54331/rpc/veo_action');
        const headers=new Headers(init.headers);expect(headers.get('x-veo-local-instance')).toBe('11111111-1111-4111-8111-111111111111');expect(headers.get('authorization')).toMatch(/^Bearer ey/);expect(headers.get('apikey')).toBeNull();
    });
    it('routes production RPCs privately and signed file URLs through the public VEO origin',async()=>{
        identity();vi.stubEnv('VEO_LOCAL_TEST','false');vi.stubEnv('VEO_LOCAL_BACKEND','true');vi.stubEnv('VEO_LOCAL_KIND','veo-local-production-v1');
        const fetcher=vi.fn(async input=>String(input).includes('/storage/')?Response.json({signedURL:'/object/sign/receipts/test.png?token=capability'}):Response.json({saved:true}));vi.stubGlobal('fetch',fetcher);
        const db=createLocalServerClient();expect((await db.rpc('veo_action',{p_actor:'actor'})).error).toBeNull();
        expect(String(fetcher.mock.calls[0][0])).toBe('http://127.0.0.1:54341/rpc/veo_action');
        const signed=await db.storage.from('receipts').createSignedUrl('test.png',60);
        expect(signed.data?.signedUrl).toBe('https://veoworkspace2.vercel.app/api/local-backend/storage/v1/object/sign/receipts/test.png?token=capability');
        await expect(localBackendFetch('https://other.example/api/local-backend/rest/v1/contacts')).rejects.toThrow('unexpected backend origin');
        await expect(localBackendFetch('http://127.0.0.1:54331/rest/v1/contacts')).rejects.toThrow('unexpected backend origin');
    });
    it('rejects mixed production and pilot flags',()=>{
        identity();vi.stubEnv('VEO_LOCAL_BACKEND','true');vi.stubEnv('VEO_LOCAL_KIND','veo-local-production-v1');expect(()=>createLocalServerClient()).toThrow('identity');
    });
});
