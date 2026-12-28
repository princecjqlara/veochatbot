import type { PeerClients, PeerId, PeerIdentity, PeerRoute } from './veo-peer-clients';
import type { WorkspaceEvent } from './veo-events';

type Page = {fb:string;tenant:string;page:string};
type Tag = PeerRoute & PeerIdentity;
type Envelope = {event:WorkspaceEvent; subject:Tag; receipt:PeerRoute};
type Operation = 'reserve'|'persist'|'claim'|'finish';
type Call = (owner:PeerId, op:Operation, input:unknown, signal:AbortSignal)=>Promise<unknown>;
const ids = [1,2,3] as const;
const valid = (value:unknown):value is string=>typeof value==='string' && /^[0-9]{1,40}$/.test(value);
const fail = ():never=>{throw new Error('Invalid peer event scope');};

export function eventQueue(pages:Page[],route:PeerClients['route'],call:Call) {
    const directory=new Map<string,Page>();
    for(const p of pages){
        if(!valid(p.fb)||directory.has(p.fb)||!p.page||!p.tenant) fail();
        route({page:p.page,tenant:p.tenant,psid:'@page'});
        directory.set(p.fb,{...p});
    }
    if(!directory.size)fail();

    function envelope(event:WorkspaceEvent):Envelope {
        const page=directory.get(event.p_fb_page)??fail();
        const body=event.p_payload as {object?:string;entry?:Record<string,unknown>[]};
        const entry=body?.entry?.[0]??fail();
        const kinds=['messaging','standby','changes'].filter(k=>Object.hasOwn(entry,k));
        const list=entry[kinds[0]];
        if(body.object!=='page'||!Array.isArray(body.entry)||body.entry.length!==1||entry.id!==page.fb||
            kinds.length!==1||!Array.isArray(list)||list.length!==1||!list[0]||
            !event.p_key.startsWith(page.fb+':'+kinds[0]+':')) return fail();
        let psid='@page';
        if(kinds[0]!=='changes'){
            const sender=list[0].sender?.id, recipient=list[0].recipient?.id;
            if(!valid(sender)||!valid(recipient)||sender===recipient)return fail();
            psid=sender===page.fb?recipient:recipient===page.fb?sender:fail();
        }
        const identity={tenant:page.tenant,page:page.page,psid};
        return {event,subject:{...identity,...route(identity)},receipt:route({...identity,psid:'@receipt/'+event.p_key})};
    }
    async function persist(events:WorkspaceEvent[],signal:AbortSignal){
        signal.throwIfAborted();
        if(!events.length||events.length>50)return fail();
        const items=events.map(envelope);
        // Reserve every key first. Redelivery repeats the same binding and a
        // local idempotent insert. A missing peer must never redirect a write.
        for(const phase of ['reserve','persist'] as const){
            const groups=new Map<PeerId,Envelope[]>();
            for(const item of items){
                const id=(phase==='reserve'?item.receipt:item.subject).owner;
                const group=groups.get(id)??[];
                group.push(item);
                groups.set(id,group);
            }
            const results=await Promise.allSettled(Array.from(groups,async ([owner,batch])=>{
                const result=await call(owner,phase,batch,signal);
                if(result!==batch.length)throw new Error('Incomplete peer event batch');
            }));
            if(results.some(r=>r.status==='rejected'))throw new Error('Peer ingestion deferred');
        }
    }
    async function drain(replay:(item:Envelope)=>Promise<Response>,budget:number,limit:number){
        const end=Date.now()+Math.min(210000,Math.max(0,budget));
        const remaining=()=>Math.max(0,end-Date.now());
        const signal=AbortSignal.timeout(Math.max(1,remaining()));
        let count=0;
        const active=new Set<PeerId>(ids);
        let errors=0;
        // One event per peer at a time. Each local claim retains the existing
        // serial-conversation and attempt checks across concurrent workers.
        while(count<limit&&remaining()>0&&active.size){
            const round=Array.from(active).slice(0,limit-count);
            await Promise.all(round.map(async owner=>{
                try{
                    const rows=await call(owner,'claim',1,signal);
                    if(!Array.isArray(rows)||rows.length>1)fail();
                    if(!Array.isArray(rows)||!rows.length){active.delete(owner);return;}
                    const row=rows[0];
                    const item=envelope(row.event);
                    if(item.subject.owner!==owner||item.subject.slot!==row.slot||
                        item.subject.generation!==row.generation||!Number.isSafeInteger(row.attempt)||row.attempt<1)fail();
                    signal.throwIfAborted();
                    let ok=false,credits=false;
                    try{
                        const response=await replay(item);
                        ok=response.ok;
                        credits=response.headers.get('x-veo-failure-stage')==='reply_credits';
                    }catch{ /* Persist a bounded retry without saving provider errors. */ }
                    const result=await call(owner,'finish',{key:item.event.p_key,attempt:row.attempt,
                        generation:row.generation,slot:row.slot,ok,credits},signal);
                    if(result!==true)throw new Error('Stale peer claim');
                    count++;
                }catch{active.delete(owner);errors++;}
            }));
        }
        if(errors)throw new Error('Peer queue incomplete');
        return count;
    }
    return {persist,drain};
}

export async function peerInbox(){
    const {createPeerClients}=await import('./veo-peer-clients');
    const config=JSON.parse(process.env.VEO_PEER_INBOX_CONFIG||'{}');
    if(process.env.VEO_CONVERSATION_ROUTING==='true'||!Array.isArray(config.pages))return fail();
    const clients=createPeerClients({owners:config.owners,epochs:config.epochs});
    const queue=eventQueue(config.pages,clients.route,async(owner,op,args,signal)=>{
        signal.throwIfAborted();
        const db=clients.clientForOwner(owner,'ingest',signal);
        const {data,error}=await db.rpc('veo_peer_inbox',{p_peer:owner,p_op:op,p_args:args});
        if(error||data==null)throw new Error('Peer queue unavailable');
        return data;
    });
    return {...queue,clients};
}
