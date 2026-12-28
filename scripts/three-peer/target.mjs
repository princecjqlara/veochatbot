import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {scopes} from './support.mjs';

// Fingerprint of the exact agreed placement from 2026-12-28. This is not a live routing epoch.
export const planId='0d2a5bb6e1949753639b1cef47ce1c3d9e506a69e2feaba5b80f3cc9037bcef9';
export const ddl=`
    CREATE SCHEMA veo_placement;
    REVOKE ALL ON SCHEMA veo_placement FROM PUBLIC, anon, authenticated, service_role;
    CREATE TABLE veo_placement.planned_slots (
        scope text PRIMARY KEY,
        peer smallint NOT NULL CHECK (peer BETWEEN 1 AND 3),
        slots smallint[] NOT NULL CHECK (cardinality(slots) BETWEEN 1 AND 1024),
        plan_id text NOT NULL CHECK (length(plan_id)=64)
    );
    ALTER TABLE veo_placement.planned_slots ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE veo_placement.planned_slots FROM PUBLIC, anon, authenticated, service_role;
`;

export function splitPlan({owners,secondaryMaps},expected=planId){
    const maps=Object.fromEntries(scopes.map(key=>[key,key==='contact'?owners:secondaryMaps[key]]));
    const hash=createHash('sha256').update(JSON.stringify(maps)).digest('hex');
    assert(hash===expected,'Unexpected placement version');
    return [1,2,3].map(peer=>scopes.map(scope=>{
        const all=maps[scope];
        assert(Array.isArray(all)&&all.length===1024&&Array.from(all).every(n=>[1,2,3].includes(n)));
        const slots=all.flatMap((id,slot)=>id===peer?[slot]:[]);
        assert(slots.length);
        return {scope,peer,slots,plan_id:hash};
    }));
}
export function mergePlan(parts,expected=planId){
    assert(parts.length===3);
    const maps={};
    for(const scope of scopes){
        const map=Array(1024).fill(0);
        for(const [i,rows] of parts.entries()){
            assert(rows.length===scopes.length);
            const row=rows.find(r=>r.scope===scope);
            assert(row?.peer===i+1&&row.plan_id===expected&&row.slots.length);
            for(const slot of row.slots){
                assert(Number.isInteger(slot)&&slot>=0&&slot<1024&&!map[slot]);
                map[slot]=row.peer;
            }
        }
        assert(!map.includes(0));
        maps[scope]=map;
    }
    const {contact:owners,...secondaryMaps}=maps;
    splitPlan({owners,secondaryMaps},expected);
    return {owners,secondaryMaps};
}

export async function readPart(db){
    const {rows:[check]}=await db.query(`SELECT c.relrowsecurity AND c.relkind='r'
        AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
        AND NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) r
            WHERE has_schema_privilege(r,'veo_placement','USAGE,CREATE')
               OR has_table_privilege(r,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES'))
        safe FROM pg_class c WHERE c.oid='veo_placement.planned_slots'::regclass`);
    assert(check?.safe,'Placement metadata permissions');
    return (await db.query('SELECT scope,peer,slots,plan_id FROM veo_placement.planned_slots')).rows;
}

export async function preparePart(db,rows){
    if(!(await db.query("SELECT to_regnamespace('veo_placement') IS NOT NULL present")).rows[0].present){
        for(const sql of ddl.split(';').map(s=>s.trim()).filter(Boolean))await db.query(sql);
        for(const {scope,peer,slots,plan_id} of rows)
            await db.query('INSERT INTO veo_placement.planned_slots VALUES($1,$2,$3,$4)',[scope,peer,slots,plan_id]);
    }
    const actual=await readPart(db);
    assert.equal(actual.length,rows.length);
    for(const r of rows)assert.deepEqual(actual.find(x=>x.scope===r.scope),r);
    return actual;
}
