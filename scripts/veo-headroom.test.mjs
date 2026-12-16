import {expect,it} from 'vitest';
import {storageGate,projectHeadroom,matchingHistoryBatches} from './lib/veo-headroom.mjs';

it('rejects swapped, unknown, duplicated and missing history batches even when totals match',()=>{
    const a={batch:'a',n:2}, b={batch:'b',n:3};
    expect(matchingHistoryBatches([a,b],[b,a])).toBe(true);
    for(const rows of [[{...a,n:3},{...b,n:2}],[a,{...b,batch:'c'}],[a,{...a,n:3}],[a],[]]){
        expect(matchingHistoryBatches([a,b],rows)).toBe(false);
        expect(matchingHistoryBatches(rows,[a,b])).toBe(false);
    }
});

it('does not certify a critical database or use physical disk as app capacity',()=>{
    for(const size of ['400000000',652039859,0,null,NaN,-1])expect(storageGate(size).ready).toBe(false);
    expect(storageGate(399999999)).toMatchObject({ready:true,optionalWorkRemainingBytes:1});
    expect(storageGate(652039859)).toMatchObject({budgetRemainingBytes:-152039859});
});
it('models active days without interpreting paused days as growth capacity',()=>{
    const result=projectHeadroom(395000000,[0,1,2,3,4,5,6,7,8,9,20].map(n=>({estimated_bytes:String(n*1000000)})));
    expect(result).toMatchObject({sampleDays:10,activeDayP90Bytes:9000000,peakActiveDayBytes:20000000});
    expect(result.scenarios[0]).toMatchObject({projectedBytes:458000000,reductionBelowOptionalLimitBytes:58000001});
    expect(result.scenarios[1]).toMatchObject({projectedBytes:665000000,reductionToBudgetBytes:165000000});
    expect(projectHeadroom(250000000,[]).forecastAvailable).toBe(false);
    expect(projectHeadroom(250000000,[{}]).ready).toBe(false);
});
