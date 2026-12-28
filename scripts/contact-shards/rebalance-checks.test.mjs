import {it} from 'vitest';
import assert from 'node:assert/strict';
import {historyCodec} from '../../src/lib/veo-shard-history.mjs';
import {digest} from '../lib/database-migration-safety.mjs';
import {owners,proveRemote,reconcileBackup} from './rebalance-checks.mjs';

const env={VEO_SHARD_02_DATA_KEY:Buffer.alloc(32,1).toString('base64url'),
    VEO_SHARD_03_DATA_KEY:Buffer.alloc(32,2).toString('base64url')};
function sample(published=false){
    const batch={n:4,batch:'batch',page_id:'page',tenant_id:'tenant',owner_id:owners[0],
        published,second_count:2,third_count:2};
    const calendar=[];
    const backup=Array.from({length:batch.n},(_,i)=>{
        const k='event'+i,dest=owners[i%2];
        const line=JSON.stringify({event_key:k,page_id:'page',status:'done',payload:{}});
        const pointer={page:'page',tenant:'tenant',owner:owners[0],batch:'batch',digest:digest(line)};
        calendar.push({k,digest:pointer.digest,dest,active:published?dest:owners[0]});
        return {line,pointer};
    });
    return {batch,calendar,backup};
}
it('preserves receipts and rejects a mismatched active owner, row or receipt',()=>{
    for(const published of [false,true]){
        const {batch,backup,calendar}=sample(published);
        assert.deepEqual(reconcileBackup(batch,backup,calendar).counts,[2,2]);
        const bad=structuredClone(calendar);
        bad[0].active=owners[1];
        assert.throws(()=>reconcileBackup(batch,backup,bad));
        assert.throws(()=>reconcileBackup(batch,backup,[...calendar.slice(1),calendar[1]]));
        backup[0].line+=' ';
        assert.throws(()=>reconcileBackup(batch,backup,calendar));
    }
});
it('supports independent commit retry only when all assigned ciphertexts still verify',()=>{
    const {batch,backup,calendar}=sample(true);
    const {records}=reconcileBackup(batch,backup,calendar);
    for(const owner of owners){
        const codec=historyCodec(env,owner);
        const rows=records.map(({pointer,key,line})=>{
            const id=codec.lookup({...pointer,owner},key);
            return {id,bucket:parseInt(id.slice(0,2),16)>>3,batch:batch.batch,
                sealed:Buffer.from(codec.seal(id,line),'hex').toString('base64')};
        });
        const run=(items,published=true)=>proveRemote(records,owner,codec,items,published);
        const expected=run(rows);
        assert.equal(expected.drop.length,2);
        const assigned=rows.filter((r,i)=>records[i].dest===owner);
        assert.deepEqual(run(assigned),{drop:[],keep:expected.keep});
        assert.throws(()=>run(assigned,false));
        assert.throws(()=>run(rows.slice(1)));
        assert.throws(()=>run(assigned.slice(1)));
        assert.throws(()=>run([...rows,rows[0]]));
        const wrong=structuredClone(rows);
        wrong[0].sealed=wrong[1].sealed;
        assert.throws(()=>run(wrong));
        if(owner===owners[0]){
            rows[0].bucket^=1;
            assert.throws(()=>run(rows));
        }
    }
});
