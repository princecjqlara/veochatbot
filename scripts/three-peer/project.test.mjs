import { expect, it } from 'vitest';
import { projection } from './project.mjs';
import { allocate, scopes } from './support.mjs';
import { preferExisting } from './reuse.mjs';

it('reuses prior routes without separating a slot or changing balanced loads',()=>{
    const before={owners:[1,2,3],loads:[1,2,3].map(()=>({contacts:10,bytes:40,orders:1}))};
    const buckets=[5,0,10].map((second,slot)=>({slot,second,third:10-second,contacts:10,bytes:40,orders:1}));
    const expected={owners:[1,3,2],loads:before.loads};
    expect(preferExisting(before,buckets)).toEqual(expected);
    expect(preferExisting(before,buckets.reverse())).toEqual(expected);
    expect(before.owners).toEqual([1,2,3]);
});

function sample(){
    const rows = Array.from({length:1024},(_,slot)=>({
        slot,contacts:2,second:1,third:1,pinned:1,orders:1,payments:1,messages:5,linked:2,activity:1,legacy:1
    }));
    const support = Object.fromEntries(scopes.map(scope=>[scope,allocate([{bytes:129}],
        [{idx:0,slot:1,n:20},{idx:0,slot:2,n:20},{idx:0,slot:3,n:20}])]));
    return {rows,support,archives:[{bytes:1024,rows:2048},{bytes:2048,rows:1024}],
        hosts:[{bytes:18000},{bytes:3500},{bytes:3100}],
        totals:{contacts:2048,orders:1024,payments:1024,contact_bytes:2048,calendar_bytes:5120,legacy_bytes:512,
            order_bytes:1024,payment_bytes:1024}};
}

it('leaves empty tables and rows without a known parent in place',()=>{
    const data = allocate([{bytes:301},{bytes:80}],[
        {idx:0,slot:12,n:1},{idx:0,slot:null,n:1},{idx:0,slot:0,n:1}
    ]);
    expect(data).toMatchObject({tables:2,unkeyed:1,retained:181});
    expect(data.slots[0]).toEqual({slot:0,n:1,bytes:100});
    expect(data.slots[12]).toEqual({slot:12,n:1,bytes:100});
    expect(()=>allocate([{bytes:1}],[{idx:0,slot:1024,n:1}])).toThrow();
    expect(()=>allocate([{bytes:1}],Array(2).fill({idx:0,slot:3,n:1}))).toThrow();
});

it('conserves every allocation once in both storage scenarios',()=>{
    const data=sample();
    const result=projection(data);
    const sum=k=>result.peers.reduce((n,p)=>n+p[k],0);
    expect(sum('bytes')).toBe(24600);
    expect(sum('bytesIfResidualStays')).toBe(24600);
    expect(sum('related')).toBe(60);
    expect(sum('pinnedToReview')).toBe(1024);
    expect(result.movable).toBe(12800+129*scopes.length);
    expect(sum('legacy')).toBe(1024);
    for(const scope of scopes){
        expect(result.work[scope].reduce((a,b)=>a+b,0)).toBe(60);
        if(scope!=='contact')expect(result.work[scope]).toEqual([20,20,20]);
    }
    expect(result.owners).toEqual(projection({...data,rows:data.rows.reverse()}).owners);
});

it('refuses missing counts, a broken route, negative residuals or duplicate slots',()=>{
    for(const mutate of [
        d=>d.totals.orders++, d=>d.rows[1].third++, d=>d.hosts[1].bytes=0,
        d=>d.rows[5].slot=4, d=>d.archives[1].rows--, d=>d.support.page.slots.pop(),
        d=>d.support.contact.slots[1].bytes=-1, d=>d.support.staff.slots[2].slot=1
    ]){
        const data=sample();
        mutate(data);
        expect(()=>projection(data)).toThrow();
    }
});
