import { responseResult } from './core.mjs';

/** Coalesce the engine's two execution slots. Stream each result separately:
 * a slow sibling must not hold a finished job's slot. An uncertain POST is
 * never replayed through a second endpoint. */
export function createCronTransport({origin,secret,fetcher=fetch,batchEnabled=()=>false,coalesceMs=40,now=Date.now}) {
    let waiting=[],timer;
    const stats={requests:0,batchedRequests:0,batchedJobs:0,standaloneRequests:0};
    async function json(response){
        const reader=response.body?.getReader();if(!reader)throw Error('Missing cron response');
        const chunks=[];let bytes=0;
        try{for(;;){const {value,done}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>1024**2)throw Error('Cron response exceeds bound');chunks.push(value);}}
        catch(error){await reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
        return JSON.parse(Buffer.concat(chunks).toString());
    }
    async function standalone(item){
        try{
            stats.requests++;stats.standaloneRequests++;
            const r=await fetcher(new URL(item.job.path,origin),{headers:{authorization:'Bearer '+secret,'user-agent':'VEO-Local-Cron/2.0'},
                signal:AbortSignal.any([item.signal,AbortSignal.timeout(item.job.timeoutSeconds*1000)]),redirect:'error',cache:'no-store'});
            item.resolve(responseResult(r.status,await json(r),r.headers.get('retry-after'),now()));
        }catch{item.reject(Error('Cron request needs recovery'));}
    }
    async function send(items){
        const pending=new Map(items.map(item=>[item.job.runId,item]));
        try{
            stats.requests++;stats.batchedRequests++;stats.batchedJobs+=items.length;
            const signal=AbortSignal.any([...items.map(i=>i.signal),AbortSignal.timeout(Math.max(...items.map(i=>i.job.timeoutSeconds))*1000+5000)]);
            const r=await fetcher(new URL('/api/cron/coordinator',origin),{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json','user-agent':'VEO-Local-Cron/2.0'},
                body:JSON.stringify({protocol:'veo-cron-batch-v1',jobs:items.map(i=>({path:i.job.path,runId:i.job.runId}))}),signal,redirect:'error',cache:'no-store'});
            if(!r.ok){
                await r.body?.cancel();for(const item of pending.values())item.resolve(responseResult(r.status,null,r.headers.get('retry-after'),now()));pending.clear();return;
            }
            if(!r.headers.get('content-type')?.startsWith('application/x-ndjson')||!r.body)throw Error('Invalid coordinator stream');
            const reader=r.body.getReader(),decoder=new TextDecoder();let buffer='',bytes=0;
            try{
                for(;;){
                    const {value,done}=await reader.read();if(value){bytes+=value.byteLength;if(bytes>2*1024**2)throw Error('Batch response exceeds bound');buffer+=decoder.decode(value,{stream:true});}
                    if(done)buffer+=decoder.decode();
                    let end;while((end=buffer.indexOf('\n'))>=0){
                        const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(!line.trim())continue;
                        const record=JSON.parse(line),item=pending.get(record.runId);
                        if(!item||record.protocol!=='veo-cron-batch-v1'||record.path!==item.job.path||!Number.isInteger(record.status)||record.status<100||record.status>599)throw Error('Batch response identity differs');
                        pending.delete(record.runId);item.resolve(responseResult(record.status,record.payload,record.retryAfter,now()));
                    }
                    if(done){if(buffer.trim())throw Error('Truncated batch response');break;}
                }
            }catch(error){await reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
            if(pending.size)throw Error('Incomplete coordinator response');
        }catch{for(const item of pending.values())item.reject(Error('Batch request needs recovery'));}
    }
    function flush(){clearTimeout(timer);timer=null;const items=waiting;waiting=[];void send(items);}
    return {stats,invoke(job,signal){
        return new Promise((resolve,reject)=>{
            const item={job,signal,resolve,reject};
            if(!batchEnabled()){void standalone(item);return;}
            waiting.push(item);if(waiting.length===2)flush();else timer=setTimeout(flush,coalesceMs);
        });
    }};
}
