// Prototype only. Feed one Page at a time so buffers never grow with the backlog.
import assert from 'node:assert/strict';
import {packCompletedEvents,restoreArchive,sha256,MAX_CHUNK_BYTES} from '../../src/lib/veo-event-archive-codec.mjs';
const limits=[250,200,160,128,100,64,32];

export async function* packPage(records,page,tenant,now){
    assert(page && tenant && Number.isSafeInteger(now));
    const bins=new Map();
    async function finish(lines){
        const {chunks,oversize}=await packCompletedEvents(lines,new Map([[page,tenant]]),{gzipLevel:3});
        assert(!oversize && chunks.length===1);
        const {manifest,compressed}=chunks[0];
        assert(manifest.row_count<=250 && compressed.length<=MAX_CHUNK_BYTES);
        return {manifest:{...manifest,compressed_sha256:sha256(compressed)},compressed};
    }
    for await(const line of records){
        assert(typeof line==='string' && !/[\r\n]/.test(line));
        const row=JSON.parse(line),bytes=Buffer.byteLength(line)+1;
        assert(row.page_id===page && row.status==='done' && row.lease_until===null && row.last_error===null
            && typeof row.event_key==='string' && row.event_key.length && Buffer.byteLength(row.event_key)<=1800
            && typeof row.received_at==='string' && Date.parse(row.received_at)<now-7*86400000
            && Number.isFinite(Date.parse(row.occurred_at)) && bytes<=8192,'Ineligible event');
        const limit=limits.find(n=>n*bytes<=MAX_CHUNK_BYTES);
        assert(limit);
        if(!bins.has(limit))bins.set(limit,[]);
        const bin=bins.get(limit);
        bin.push(line);
        if(bin.length===limit){
            bins.delete(limit);
            yield await finish(bin);
        }
    }
    for(const bin of bins.values())yield await finish(bin);
}

// Both copies must verify before retirement. Recovery may explicitly use a
// single remaining verified copy against a separately retained manifest.
export async function recoverCopy(bytes,manifest){
    assert.equal(bytes.length,manifest.compressed_bytes);
    assert.equal(sha256(bytes),manifest.compressed_sha256,'Compressed archive differs');
    const {records}=await restoreArchive(bytes,manifest);
    return records;
}
export async function verifyPair(first,second,manifest){
    assert(first!==second && first && second,'Two separate copies required');
    const lines=await recoverCopy(first,manifest);
    assert.deepEqual(await recoverCopy(second,manifest),lines);
    return lines;
}
