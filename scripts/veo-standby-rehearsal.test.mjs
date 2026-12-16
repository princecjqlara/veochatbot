import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {historyCodec, SHARD_OWNER, THIRD_HISTORY_OWNER} from '../src/lib/veo-shard-history.mjs';
import {prepareStandbyGroup} from './lib/veo-standby-rehearsal.mjs';

const env={VEO_SHARD_02_DATA_KEY:randomBytes(32).toString('base64url'),
    VEO_SHARD_03_DATA_KEY:randomBytes(32).toString('base64url')};
const codec=historyCodec(env);
function row(key,batch='source'){
    const line=JSON.stringify({page_id:'page',event_key:key,status:'done'});
    const pointer={owner:SHARD_OWNER,tenant:'tenant',batch,page:'page',
        digest:createHash('sha256').update(line).digest('hex')};
    return {key,pointer,sealed:codec.seal(codec.lookup(pointer,key),line)};
}
test('standby roundtrip keeps source intact and detects missing, extra and swapped ciphertext',()=>{
    const source=[row('one'),row('two')];
    const saved=structuredClone(source);
    const {items,compare}=prepareStandbyGroup(source,env);
    const [a,b]=items;
    assert.equal(a.pointer.owner,THIRD_HISTORY_OWNER);
    assert.notEqual(a.batch,source[0].pointer.batch);
    assert.equal(a.batch,b.batch);
    const data={[b.id]:b.sealed,[a.id]:a.sealed};
    compare(data);
    assert.deepEqual(source,saved);
    assert.throws(()=>compare({[a.id]:a.sealed}));
    assert.throws(()=>compare({...data,extra:b.sealed}));
    assert.throws(()=>compare({[a.id]:b.sealed,[b.id]:a.sealed}));
});
test('rejects duplicate, mismatched, corrupt and oversized source groups',()=>{
    const a=row('one');
    for(const group of [[],[a,a],[a,row('two','other')],[{...a,sealed:'00'}],
        Array.from({length:26},(_,i)=>row(String(i)))])
        assert.throws(()=>prepareStandbyGroup(group,env));
    assert.throws(()=>prepareStandbyGroup([a],{...env,VEO_SHARD_03_DATA_KEY:env.VEO_SHARD_02_DATA_KEY}));
});
