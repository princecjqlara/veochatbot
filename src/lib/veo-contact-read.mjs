import {customerDestination} from './veo-customer-shards.mjs';
import {SHARD_OWNER,THIRD_HISTORY_OWNER} from './veo-shard-history.mjs';

const validId=value=>typeof value==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
function check(ok){if(!ok)throw Error('Incomplete contact read');}
export function mergeContactSlices(slices,scope,pages,page,offset){
    const limit=25,take=offset+limit,items=[],ids=new Set();
    const names=new Map(pages.map(p=>[p.id,p.name]));
    let total=0;
    check(slices.length===3&&Number.isInteger(offset)&&offset>=0&&offset<=100);
    for(const [index,slice] of slices.entries()){
        check(slice?.peer===index+1&&Number.isSafeInteger(slice.total)&&slice.total>=0
            &&Array.isArray(slice.items)&&slice.items.length===Math.min(take,slice.total));
        total+=slice.total;
        for(const row of slice.items){
            check(validId(row.id)&&!ids.has(row.id)&&validId(row.page_id)&&names.has(row.page_id)
                &&scope.page_ids.includes(row.page_id)&&(!page||page===row.page_id)
                &&typeof row.psid==='string'&&typeof row.pipeline_stage==='string'
                &&typeof row.sort_time==='string'&&(row.last_interaction_at===null
                    ?row.sort_time==='':/^\d{20}$/.test(row.sort_time)&&typeof row.last_interaction_at==='string'));
            ids.add(row.id);
            items.push(row);
        }
    }
    const selected=items.sort((a,b)=>a.sort_time===b.sort_time?(a.id<b.id?-1:1)
        :(a.sort_time>b.sort_time?-1:1)).slice(offset,take);
    check(selected.length===Math.max(0,Math.min(limit,total-offset)));
    return {total,offset,limit,items:selected.map(r=>({id:r.id,page_id:r.page_id,name:r.name,psid:r.psid,
        pipeline_stage:r.pipeline_stage,profile_pic:r.profile_pic,last_interaction_at:r.last_interaction_at,
        page_name:names.get(r.page_id)}))};
}

async function readSlice(ticket,signal){
    const owner=ticket.peer===2?SHARD_OWNER:THIRD_HISTORY_OWNER;
    const {url,secret}=customerDestination(owner);
    const response=await fetch(url+'/rest/v1/rpc/veo_contact_read_slice',{
        method:'POST',cache:'no-store',redirect:'error',signal,
        headers:{apikey:secret,'Content-Type':'application/json'},
        body:JSON.stringify({p_body:ticket.body,p_mac:ticket.mac})
    });
    check(response.ok);
    return response.json();
}
// Only for the period when DB1 is still the full transactional authority.
// A failed comparison discards all three slices before repeating on DB1.
export async function readContactList(db,scope,pages,page,term,offset,signal,read=readSlice){
    const args={p_actor:scope.user_id,p_page:page,p_search:term};
    if(offset<=100&&(!page||scope.page_ids.includes(page))&&scope.launch_at){
        try{
            const timeout=AbortSignal.any([signal,AbortSignal.timeout(3500)]);
            const name='veo_contact_read_start';
            const {data,error}=await db.rpc(name,{...args,p_take:offset+25}).abortSignal(timeout);
            if(error?.code==='42501')return {error,data:null};
            check(!error&&data?.actor===scope.user_id&&data.tenant===scope.tenant_id
                &&Array.isArray(data.tickets)&&data.tickets.length===2);
            const slices=await Promise.all(data.tickets.map(async(ticket,i)=>{
                check(ticket.peer===i+2&&ticket.mac&&ticket.body);
                return read(ticket,timeout);
            }));
            return {data:mergeContactSlices([data.local,...slices],scope,pages,page,offset),error:null};
        }catch{
            signal.throwIfAborted();
        }
    }
    return db.rpc('veo_contacts_page',{...args,p_offset:offset,p_limit:25});
}
