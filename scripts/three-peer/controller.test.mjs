import {it,expect} from 'vitest';
import {scopes} from './support.mjs';
import {evaluate,trend,transferPlan} from './controller.mjs';

const load=contacts=>({contacts,orders:1,messages:5,activity:1,linked:3,payments:1});
const hot=[load(100),load(100),load(140)];
it('ranks low activity slots for review while excluding pins and financial chains',()=>{
    const owners=Array.from({length:1024},(_,i)=>i%3+1);
    const rows=owners.map((_,slot)=>({slot,contacts:1,messages:100,activity:slot,
        pinned:slot===1?1:0,legacy:slot===2?1:0,orders:slot===4?1:0,payments:slot===5?1:0}));
    const result=transferPlan(rows,owners);
    expect(result.reviewFirst).toEqual([7,8]);
    expect(result.slots[0].action).toBe('retain_contact_master');
    expect(transferPlan(rows.reverse(),owners)).toEqual(result);
    expect(()=>transferPlan(rows.slice(1),owners)).toThrow();
});
it('requires sustained drift on distinct consecutive Manila dates',()=>{
    const first=trend(hot,'2026-12-28T15:59:00Z');
    expect(first.high).toEqual(['contacts']);
    expect(first.sustained).toEqual([]);
    expect(trend(hot,'2026-12-28T15:59:30Z',first)).toEqual(first);
    const second=trend(hot,'2026-12-28T16:01:00Z',first);
    expect(second.sustained).toEqual(['contacts']);
    expect(trend(hot,'2026-12-28T16:02:00Z',second)).toEqual(second);
    expect(trend(hot,'2026-12-30T05:00:00Z',first).sustained).toEqual([]);
    expect(trend([load(101),load(100),load(99)],'2026-12-28T16:02:00Z',first).high).toEqual([]);
});
it('measures new traffic on fixed slots independent of query order and scope',()=>{
    const owners=Array.from({length:1024},(_,i)=>i%3+1);
    const rows=owners.map((_,slot)=>({...load(slot===7?100:0),slot,pinned:0,legacy:0}));
    const support=Object.fromEntries(scopes.map(k=>[k,{slots:rows.map(({slot})=>({slot,n:slot===7?150:0}))}]));
    const prepared={owners,secondaryMaps:Object.fromEntries(scopes.map(k=>[k,owners.map(n=>n%3+1)]))};
    const result=evaluate({rows,support},prepared);
    expect(result.map(r=>r.contacts)).toEqual([0,100,0]);
    expect(result.map(r=>r.support.contact)).toEqual([0,150,0]);
    expect(result.map(r=>r.support.page)).toEqual([0,0,150]);
    expect(evaluate({rows:rows.slice().reverse(),support},prepared)).toEqual(result);
    expect(()=>evaluate({rows:rows.with(44,rows[0]),support},prepared)).toThrow();
    expect(()=>evaluate({rows:rows.slice(1),support},prepared)).toThrow();
});
