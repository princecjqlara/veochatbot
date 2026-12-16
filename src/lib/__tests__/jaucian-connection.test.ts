import {afterEach,expect,it,vi} from 'vitest';
import {jaucianConnection,postJaucian} from '../jaucian-connection';
import {queueIncentiveNotices} from '../veo-incentive-delivery';
import {queueReceiptDeletions} from '../veo-receipt-deletion';

afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
it.each([['','secret'],['https://bot.test',''],['https://bot.test','  '],['http://bot.test','secret'],['https://name@bot.test','secret']])(
    'does no queue work with an incomplete connection %s',async(url,secret)=>{
        vi.stubEnv('VEO_JAUCIAN_URL',url);vi.stubEnv('VEO_JAUCIAN_SECRET',secret);
        const db={from:vi.fn()};
        expect(jaucianConnection()).toBeNull();
        expect(await queueIncentiveNotices(db)).toMatchObject({queued:0,skipped:true});
        expect(await queueReceiptDeletions(db)).toMatchObject({queued:0,retry:true});
        expect(db.from).not.toHaveBeenCalled();
    });
it('posts only to the bridge with a bounded request and redirects disabled',async()=>{
    vi.stubEnv('VEO_JAUCIAN_URL','https://bot.test/old');vi.stubEnv('VEO_JAUCIAN_SECRET','fixture');
    const fetcher=vi.fn(async()=>Response.json({ok:true}));vi.stubGlobal('fetch',fetcher);
    await postJaucian(jaucianConnection()!,{action:'incentive'},10000);
    expect(fetcher).toHaveBeenCalledWith(new URL('https://bot.test/api/veo/handoff'),
        expect.objectContaining({redirect:'error',method:'POST',signal:expect.any(AbortSignal)}));
});
