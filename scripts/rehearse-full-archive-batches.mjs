// Offline only. Match the observed totals in each size tier with synthetic
// Page distributions. Payload text and compressibility are deliberately synthetic.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {packPage,verifyPair,recoverCopy} from './lib/veo-archive-packing-trial.mjs';
const tiers=[[250,333817,1339,683],[200,34662,178,1180],[160,965,11,1450],[128,566,9,1930],
    [100,74,6,2350],[64,63,5,3550],[32,74,7,7200]];
const now=Date.parse('2026-12-15T00:00:00Z');
const digest=s=>createHash('sha256').update(s).digest('base64url');
function line(page,index,width){
    const mid='m_'+digest(page+'-'+index),key=page+':messaging:'+mid;
    const base={page_id:page,event_key:key,status:'done',occurred_at:'2026-11-30T02:01:03.121456Z',
        received_at:'2026-11-30T02:02:03.001012Z',lease_until:null,last_error:null,
        payload:{entry:[{messaging:[{sender:{id:'123'},message:{mid,text:'Hello 🌏'}}]}]},padding:''};
    const str=JSON.stringify(base);
    return JSON.stringify({...base,padding:'a'.repeat(width-Buffer.byteLength(str)-1)});
}
const result={synthetic:true,rows:0,groups:0,raw:0,paired:0,maxBytes:0,maxRows:0};
const start=performance.now();
for(const [limit,total,groups,width] of tiers){
    const pages=Math.min(groups,8);
    const rows=Array(pages).fill(1);
    rows[0]+=(groups-pages)*limit;
    let left=total-rows.reduce((s,n)=>s+n,0);
    for(let p=0;p<pages;p++){
        const add=Math.min(left,limit-1);
        rows[p]+=add;
        left-=add;
    }
    assert.equal(left,0);
    const prev=result.groups;
    for(const [p,n] of rows.entries()){
        const page=String(100+p);
        function* source(){for(let i=0;i<n;i++)yield line(page,limit+'-'+i,width);}
        let restored=0;
        for await(const {manifest,compressed} of packPage(source(),page,'demo',now)){
            const backup=Buffer.from(compressed);
            const lines=await verifyPair(compressed,backup,manifest);
            for(const record of lines)assert.equal(record,line(page,limit+'-'+restored++,width));
            if(!result.groups){
                const damaged=Buffer.from(compressed);
                damaged[0]^=1;
                await assert.rejects(verifyPair(damaged,backup,manifest));
                await assert.rejects(verifyPair(compressed,null,manifest));
                assert.deepEqual(await recoverCopy(backup,manifest),lines);
            }
            result.groups++;
            result.rows+=lines.length;
            result.raw+=manifest.raw_bytes;
            result.paired+=compressed.length*2;
            result.maxBytes=Math.max(result.maxBytes,manifest.raw_bytes);
            result.maxRows=Math.max(result.maxRows,lines.length);
        }
        assert.equal(restored,n);
    }
    assert.equal(result.groups-prev,groups);
}
assert.equal(result.rows,370221);
assert.equal(result.groups,1555);
console.log(JSON.stringify({...result,ms:Math.round(performance.now()-start)},null,2));
