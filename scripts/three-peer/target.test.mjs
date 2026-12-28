import {PGlite} from '@electric-sql/pglite';
import {expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {scopes} from './support.mjs';
import {splitPlan,mergePlan,preparePart,readPart} from './target.mjs';

const owners=Array.from({length:1024},(_,i)=>1+i%3);
const {contact,...secondaryMaps}=Object.fromEntries(scopes.map(k=>[k,owners]));
const seed={owners,secondaryMaps};
const hash=createHash('sha256').update(JSON.stringify({contact,...secondaryMaps})).digest('hex');
it('reconstructs exactly one peer per scope and rejects modified slots',()=>{
    const parts=splitPlan(seed,hash);
    expect(mergePlan(parts,hash)).toEqual(seed);
    expect(()=>splitPlan(seed)).toThrow();
    for(const change of [
        p=>p[0][0].slots.pop(),p=>p[2][3].slots.push(0),p=>p[1][0].peer=3,
        p=>p[0][2].plan_id='bad',p=>p[1].pop(),p=>p.pop()
    ]){
        const copy=structuredClone(parts);
        change(copy);
        expect(()=>mergePlan(copy,hash)).toThrow();
    }
});
it('can resume immutable staging, rejects other plans and fails closed on grant changes',async()=>{
    const db=new PGlite();
    try{
        await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
        const parts=splitPlan(seed,hash);
        await db.transaction(tx=>preparePart(tx,parts[0]));
        await db.transaction(tx=>preparePart(tx,parts[0]));
        await expect(db.transaction(tx=>preparePart(tx,parts[2]))).rejects.toThrow();
        expect(await readPart(db)).toHaveLength(6);
        await db.exec('GRANT SELECT ON veo_placement.planned_slots TO anon');
        await expect(readPart(db)).rejects.toThrow();
    }finally{await db.close();}
},30000);
