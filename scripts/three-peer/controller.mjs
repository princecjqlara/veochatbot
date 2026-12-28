import assert from 'node:assert/strict';
import { storageGate } from '../lib/veo-headroom.mjs';
import { scopes } from './support.mjs';
import { planId,splitPlan } from './target.mjs';
import { projection } from './project.mjs';
import { readiness } from './readiness.mjs';

const fields=['contacts','messages','linked','activity','orders','payments','legacy','pinned'];
const blank=keys=>Object.fromEntries(keys.map(k=>[k,0]));

export function evaluate(snapshot,prepared){
    const loads=[1,2,3].map(peer=>({peer,...blank(fields),support:blank(scopes)}));
    const slots=new Set();
    for(const row of snapshot.rows){
        assert(Number.isInteger(row.slot)&&row.slot>=0&&row.slot<1024&&!slots.has(row.slot));
        slots.add(row.slot);
        const owner=loads[prepared.owners[row.slot]-1];
        for(const k of fields){
            assert(Number.isSafeInteger(row[k])&&row[k]>=0);
            owner[k]+=row[k];
        }
        for(const scope of scopes){
            const map=scope==='contact'?prepared.owners:prepared.secondaryMaps[scope];
            const entry=snapshot.support[scope].slots[row.slot];
            assert(entry.slot===row.slot&&Number.isSafeInteger(entry.n)&&entry.n>=0);
            loads[map[row.slot]-1].support[scope]+=entry.n;
        }
    }
    assert.equal(slots.size,1024);
    return loads;
}

// The measurement changes each day. The prepared assignment is fixed until a
// separate reviewed generation replaces it. Distinct daily samples prevent flapping.
export function trend(loads,measuredAt,previous){
    const day=Math.floor((Date.parse(measuredAt)+8*3600000)/86400000);
    assert(Number.isSafeInteger(day));
    const high=[];
    for(const k of ['contacts','messages','linked','activity','orders','payments']){
        const counts=loads.map(l=>l[k]);
        const mean=counts.reduce((a,b)=>a+b,0)/3;
        if(Math.max(...counts.map(n=>Math.abs(n-mean)))>Math.max(2,mean*0.05))high.push(k);
    }
    const sustained=previous?.day===day-1 ? high.filter(k=>previous.high?.includes(k)):
        previous?.day===day ? high.filter(k=>previous.sustained?.includes(k)):[];
    return {day,high,sustained};
}

// Physical contact masters and the calendar are still on DB1. Existing history
// routes do not prove which historical bodies are present on the destination.
export function transferPlan(rows,owners){
    const slots=rows.map(r=>{
        const peer=owners[r.slot];
        assert([1,2,3].includes(peer));
        const holds=[];
        if(r.pinned||r.legacy)holds.push('history_pin');
        if(r.orders||r.payments)holds.push('financial_chain');
        return {slot:r.slot,peer,contacts:r.contacts,messages:r.messages,activity:r.activity,
            action:peer===1?'retain_contact_master':'stage_contact_master',holds};
    }).sort((a,b)=>a.holds.length-b.holds.length||a.activity-b.activity||
        a.messages-b.messages||a.contacts-b.contacts||a.slot-b.slot);
    assert(slots.length===1024&&new Set(slots.map(s=>s.slot)).size===1024);
    const reviewFirst=[2,3].map(peer=>slots.find(s=>s.peer===peer&&s.contacts>0&&!s.holds.length)?.slot??null);
    return {slots,reviewFirst};
}

export function daily({snapshot,catalog,prepared},previous,now=Date.now()){
    splitPlan(prepared);
    const measuredAt=new Date(snapshot.totals.measured_at).toISOString();
    const age=now-Date.parse(measuredAt);
    assert(age>=-60000&&age<=6*60000,'Stale measurement');
    const proposal={...projection(snapshot),measuredAt,mode:'simulation',activationAllowed:false};
    const gate=readiness({snapshot:{...snapshot,totals:{...snapshot.totals,measured_at:measuredAt}},catalog,proposal});
    assert(gate.blocked&&!gate.reasons.some(code=>['projection_mismatch','invalid_snapshot','measurement_mismatch'].includes(code)));
    const planned=evaluate(snapshot,prepared);
    const {slots,reviewFirst}=transferPlan(snapshot.rows,prepared.owners);
    const worklist={planId,measuredAt,executable:false,slots};
    const drift=trend(planned,measuredAt,previous?.planId===planId?previous.drift:null);
    const current=snapshot.hosts.map((h,i)=>({peer:i+1,bytes:h.bytes,optionalWorkReady:storageGate(h.bytes).ready}));
    const oldest=previous?.measuredAt;
    const gap=oldest?(Date.parse(measuredAt)-Date.parse(oldest))/3600000:null;
    const status={planId,measuredAt,checkedAt:new Date(now).toISOString(),state:'measured',serving:false,
        missedCheck:gap!==null&&gap>26,current,planned,drift,gate,catalog,reviewFirst,
        candidate:proposal.peers,candidateChanges:proposal.owners.filter((n,i)=>n!==prepared.owners[i]).length,
        unassigned:Object.fromEntries(scopes.map(scope=>[scope,snapshot.support[scope].unkeyed])),
        refreshRecommended:drift.sustained.length>0,capacityWarning:current.some(h=>!h.optionalWorkReady)};
    return {status,proposal,worklist};
}
