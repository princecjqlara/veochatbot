import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {plan} from './plan.mjs';
import {preferExisting} from './reuse.mjs';
import {runPilot} from './pilot.mjs';
import {runScale} from './scale.mjs';
import {scopes} from './support.mjs';

const sum=(rows,key)=>rows.reduce((n,r)=>n+r[key],0);
const even=total=>[0,1,2].map(i=>Math.floor((total+2-i)/3));

// Apportion the measured allocation once. This is a sizing model, not a row manifest.
function apportion(rows,key,bytes) {
    assert(Number.isSafeInteger(bytes)&&bytes>=0);
    const n=sum(rows,key);
    assert(Number.isSafeInteger(n*bytes));
    if(!n){assert(!bytes);return rows.map(()=>0);}
    let seen=0;
    return rows.map(r=>{
        const before=Math.floor(seen*bytes/n);
        seen+=r[key];
        return Math.floor(seen*bytes/n)-before;
    });
}
export function projection({hosts,archives,totals,rows,support}){
    assert(hosts.length===3&&archives.length===2&&rows.length===1024);
    for(const host of [...hosts,...archives])assert(Number.isSafeInteger(host.bytes)&&host.bytes>=0);
    for(const a of archives)assert(Number.isSafeInteger(a.rows)&&a.rows>=0);
    for(const scope of scopes){
        const {slots,unkeyed,retained,tables}=support[scope];
        assert(slots.length===1024&&Number.isSafeInteger(tables)&&tables>0);
        assert([unkeyed,retained].every(n=>Number.isSafeInteger(n)&&n>=0));
        for(const [i,s] of slots.entries()){
            assert(s.slot===i&&Number.isSafeInteger(s.n)&&s.n>=0&&Number.isSafeInteger(s.bytes)&&s.bytes>=0);
        }
    }
    const sorted=[...rows].sort((a,b)=>a.slot-b.slot);
    for(const [i,r] of sorted.entries()){
        assert.equal(r.slot,i);
        for(const k of ['contacts','messages','orders','payments','activity','linked','pinned','second','third','legacy'])
            assert(Number.isSafeInteger(r[k])&&r[k]>=0);
        assert(r.contacts===r.second+r.third&&r.pinned<=r.contacts&&r.activity<=r.messages&&r.linked<=r.messages);
    }
    for(const k of ['contacts','orders','payments'])assert.equal(sum(rows,k),totals[k]);
    const archiveN=sum(archives,'rows'),linked=sum(rows,'linked'),legacy=sum(rows,'legacy');
    assert(archiveN===linked+legacy&&linked>0&&archives[0].rows>=legacy);
    const bodyBytes=archives.map(r=>r.bytes);
    const legacyBody=legacy?Math.round(bodyBytes[0]*legacy/archives[0].rows):0;
    const cost=[
        apportion(sorted,'messages',totals.calendar_bytes),
        apportion(sorted,'linked',bodyBytes[0]+bodyBytes[1]-legacyBody),
        apportion(sorted,'legacy',legacyBody+totals.legacy_bytes),
        apportion(sorted,'contacts',totals.contact_bytes),
        support.contact.slots.map(s=>s.bytes),
        apportion(sorted,'orders',totals.order_bytes),
        apportion(sorted,'payments',totals.payment_bytes)
    ];
    const buckets=sorted.map((r,i)=>({...r,related:support.contact.slots[i].n,bytes:cost.reduce((n,a)=>n+a[i],0)}));
    const secondaryMaps={},work={};
    const extra=[0,0,0];
    for(const scope of scopes){
        if(scope==='contact')continue;
        const distribution=plan({
            buckets:support[scope].slots.map(({slot,n,bytes})=>({slot,activity:n,contacts:0,messages:0,bytes})),
            baseBytes:[0,0,0]
        });
        secondaryMaps[scope]=distribution.owners;
        work[scope]=distribution.loads.map(({activity})=>activity);
        distribution.loads.forEach(({bytes},i)=>{extra[i]+=bytes;});
    }
    const movable=sum(buckets,'bytes')+extra.reduce((a,b)=>a+b,0);
    const primaryBytes=movable-bodyBytes[0]-bodyBytes[1];
    const residual=hosts.map((h,i)=>h.bytes-(i?bodyBytes[i-1]:primaryBytes));
    assert(residual.every(n=>Number.isSafeInteger(n)&&n>=0));
    const unallocated=residual.reduce((n,b)=>n+b,0);
    const initial=plan({buckets,baseBytes:even(unallocated).map((v,i)=>v+extra[i])});
    const {owners,loads}=preferExisting(initial,buckets);
    const before=sorted.reduce((n,r)=>n+r.contacts-(initial.owners[r.slot]===1?0:
        initial.owners[r.slot]===2?r.second:r.third),0);
    work.contact=[1,2,3].map(id=>sum(support.contact.slots.filter(s=>owners[s.slot]===id),'n'));
    for(const scope of scopes)assert.equal(work[scope].reduce((a,b)=>a+b,0),sum(support[scope].slots,'n'));
    const peers=loads.map((load,i)=>{
        const slots=sorted.filter(r=>owners[r.slot]===i+1);
        const previouslyHere=i===0?0:sum(slots,i===1?'second':'third');
        return {peer:i+1,slots:slots.length,...load,linked:sum(slots,'linked'),orders:sum(slots,'orders'),
            payments:sum(slots,'payments'),contactRouteChanges:load.contacts-previouslyHere,
            pinnedToReview:sum(slots,'pinned'),bytesIfResidualStays:load.bytes-even(unallocated)[i]+residual[i]};
    });
    for(const key of ['contacts','messages','orders','payments','activity','linked','legacy'])
        assert.equal(sum(peers,key),sum(sorted,key));
    assert.equal(sum(peers,'bytes'),sum(hosts,'bytes'));
    assert.equal(sum(peers,'bytesIfResidualStays'),sum(hosts,'bytes'));
    const missing=hosts.map((h,i)=>({peer:i+1,missing:['contacts','calendar','orders','ingress'].filter(k=>h[k]!==true)}));
    const avoidedRouteChanges=before-sum(peers,'contactRouteChanges');
    assert(avoidedRouteChanges>=0);
    return {owners,secondaryMaps,work,peers,movable,residual,unallocated,missing,avoidedRouteChanges};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
    assert.equal(process.argv.length,2);
    const snapshot=JSON.parse(readFileSync('.vercel/three-peer-load.json','utf8'));
    const candidate=projection(snapshot);
    const rehearsal=runPilot(candidate.owners);
    const scale=runScale(snapshot.rows,candidate.owners);
    for(const [i,peer] of scale.peers.entries()){
        for(const [k,n] of Object.entries(peer))assert.equal(candidate.peers[i][k],n);
    }
    const artifact={mode:'simulation',measuredAt:snapshot.totals.measured_at,
        ...candidate,rehearsal,scale,activationAllowed:false};
    writeFileSync('.vercel/three-peer-proposal.json',JSON.stringify(artifact,null,2),{mode:0o600});
    const {owners,secondaryMaps,...summary}=artifact;
    console.log(JSON.stringify(summary,null,2));
}
