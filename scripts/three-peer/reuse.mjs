// Preserve the near-equal loads while avoiding needless changes to existing
// contact routes. A route is not proof of physical storage on that peer.
export function preferExisting({owners,loads},buckets) {
    const result=owners.slice();
    const next=loads.map(load=>({...load}));
    const keys=Object.keys(loads[0]);
    const margins=keys.map(key=>{
        const values=loads.map(load=>load[key]);
        const mean=values.reduce((a,b)=>a+b,0)/3;
        const margin=['orders','payments','legacy'].includes(key)?0:Math.floor(mean*0.001);
        return [Math.min(...values,Math.ceil(mean-margin)),Math.max(...values,Math.floor(mean+margin))];
    });
    const kept=(r,peer)=>peer===2?r.second:peer===3?r.third:0;
    function allowed(a,b,left,right){
        return keys.every((k,i)=>{
            const d=b[k]-a[k];
            const [lo,hi]=margins[i];
            return left[k]+d>=lo&&left[k]+d<=hi&&right[k]-d>=lo&&right[k]-d<=hi;
        });
    }
    function swap(a,b){
        const from=result[a.slot],to=result[b.slot];
        result[a.slot]=to;
        result[b.slot]=from;
        for(const k of keys){
            const d=b[k]-a[k];
            next[from-1][k]+=d;
            next[to-1][k]-=d;
        }
    }
    const ordered=buckets.slice().sort((a,b)=>b.contacts-a.contacts||a.slot-b.slot);
    for(let round=0;round<4;round++){
        let changed=false;
        for(const a of ordered){
            const from=result[a.slot];
            const left=next[from-1];
            let best=0,pair;
            for(const b of ordered){
                const to=result[b.slot];
                if(from===to)continue;
                const gain=kept(a,to)+kept(b,from)-kept(a,from)-kept(b,to);
                if(gain<=best)continue;
                const right=next[to-1];
                if(allowed(a,b,left,right)){
                    best=gain;
                    pair=b;
                }
            }
            if(!pair)continue;
            swap(a,pair);
            changed=true;
        }
        if(!changed)break;
    }
    // Tighten the contact split, trading the fewest retained routes for each
    // improvement. Equal-size slots can still have very different workloads.
    const spread=()=>Math.max(...next.map(l=>l.contacts))-Math.min(...next.map(l=>l.contacts));
    for(let round=0;round<12&&spread()>1;round++){
        const gap=spread();
        const counts=next.map(l=>l.contacts);
        const from=counts.indexOf(Math.max(...counts))+1;
        const to=counts.indexOf(Math.min(...counts))+1;
        const left=next[from-1],right=next[to-1];
        const destinations=ordered.filter(b=>result[b.slot]===to);
        let best=Infinity,pair;
        for(const a of ordered){
            if(result[a.slot]!==from)continue;
            for(const b of destinations){
                const change=a.contacts-b.contacts;
                if(change<=0||change>=gap)continue;
                const loss=kept(a,from)+kept(b,to)-kept(a,to)-kept(b,from);
                const price=loss/Math.min(change,gap-change);
                if(price>=best)continue;
                if(allowed(a,b,left,right)){
                    best=price;
                    pair=[a,b];
                }
            }
        }
        if(!pair)break;
        swap(...pair);
    }
    const retained=map=>ordered.reduce((n,r)=>n+kept(r,map[r.slot]),0);
    return retained(result)>=retained(owners)?{owners:result,loads:next}:{owners,loads};
}
