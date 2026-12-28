import {it,expect} from 'vitest';
import {expectedHistory,withPlacement} from '../lib/veo-history-directory.mjs';
import {SHARD_OWNER,THIRD_HISTORY_OWNER} from '../../src/lib/veo-shard-history.mjs';
const original={batch:'1',owner_id:SHARD_OWNER,n:8,number:42,last_number:50,recent:false,split:false};
it('distinguishes pre-mirror, mirrored, migrated and new contact batches',()=>{
    const rows=[original,{...original,batch:'2',recent:true},
        {...original,batch:'3',recent:true,split:true,second_count:2,third_count:6},
        {...original,batch:'4',recent:true,number:54,owner_id:THIRD_HISTORY_OWNER}].map(withPlacement);
    expect(expectedHistory(rows,'second_count')).toEqual([{batch:'1',n:8},{batch:'2',n:8},{batch:'3',n:2}]);
    expect(expectedHistory(rows,'third_count')).toEqual([{batch:'2',n:8},{batch:'3',n:6},{batch:'4',n:8}]);
});
it('rejects unknown placements and incomplete split counts',()=>{
    expect(()=>withPlacement({...original,owner_id:'unexpected'})).toThrow();
    expect(()=>withPlacement({...original,split:true,second_count:3,third_count:4})).toThrow();
});
