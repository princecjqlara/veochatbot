import assert from 'node:assert/strict';
import {digest} from '../lib/database-migration-safety.mjs';
import {SHARD_OWNER,THIRD_HISTORY_OWNER} from '../../src/lib/veo-shard-history.mjs';

export const owners=[SHARD_OWNER,THIRD_HISTORY_OWNER];

// The encrypted local backup contains the original owner, never a rewritten pointer.
// Validate every row against the immutable source before deriving destination lookups.
export function reconcileBackup(b,backup,calendar){
    assert.equal(backup.length,b.n);
    assert.equal(calendar.length,b.n);
    const links=new Map(calendar.map(row=>[row.k,row]));
    assert.equal(links.size,b.n);
    const counts=[0,0];
    const records=backup.map(({line,pointer})=>{
        const row=JSON.parse(line),key=row.event_key,link=links.get(key);
        assert(row.page_id===b.page_id && row.status==='done' && link && links.delete(key));
        assert(pointer.batch===b.batch && pointer.page===b.page_id && pointer.tenant===b.tenant_id);
        assert(pointer.owner===b.owner_id && link.digest===pointer.digest && digest(line)===pointer.digest);
        const index=owners.indexOf(link.dest);
        assert(index>=0 && link.active===(b.published?link.dest:b.owner_id));
        counts[index]++;
        return {pointer,line,key,dest:link.dest,hasBody:!!row.payload?.entry?.[0]?.id};
    });
    if(b.published)assert.deepEqual(counts,[b.second_count,b.third_count]);
    return {records,counts};
}

// A lost commit response is safe to resume. Each database transaction must
// leave its entire copy intact or only the records assigned to it.
export function proveRemote(records,owner,codec,rows,published){
    const byKey=new Map();
    for(const rec of records){
        const ptr={...rec.pointer,owner};
        const id=codec.lookup(ptr,rec.key);
        assert(!byKey.has(id));byKey.set(id,{ptr,rec});
    }
    const drop=[],keep=[];
    for(const row of rows){
        const item=byKey.get(row.id);
        assert(item&&byKey.delete(row.id));
        const {ptr,rec}=item;
        assert(row.batch===ptr.batch);
        if(owner===SHARD_OWNER)assert.equal(row.bucket,parseInt(row.id.slice(0,2),16)>>3);
        const body=Buffer.from(row.sealed,'base64');
        assert(codec.open(ptr,rec.key,body.toString('hex'))===rec.line);
        const proof={batch:row.batch,id:row.id,proof:digest(body)};
        (rec.dest===owner?keep:drop).push(proof);
    }
    assert(!byKey.size || (published && !drop.length && [...byKey.values()].every(x=>x.rec.dest!==owner)));
    return {drop,keep};
}
