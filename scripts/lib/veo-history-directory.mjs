import assert from 'node:assert/strict';
import {SHARD_OWNER,THIRD_HISTORY_OWNER} from '../../src/lib/veo-shard-history.mjs';

// A split's counts describe the final layout. A pending cleanup must still
// signal extra rows until the reader grace period and pruning finish.
export function withPlacement(row){
    const {n,number,last_number,recent,owner_id,split}=row;
    assert([SHARD_OWNER,THIRD_HISTORY_OWNER].includes(owner_id));
    assert(Number.isInteger(n)&&n>0&&Number.isInteger(number)&&Number.isInteger(last_number));
    const mirrored=!split&&recent&&number<=last_number;
    const second_count=split?row.second_count:mirrored||owner_id===SHARD_OWNER?n:0;
    const third_count=split?row.third_count:mirrored||owner_id===THIRD_HISTORY_OWNER?n:0;
    assert([second_count,third_count].every(count=>Number.isInteger(count)&&count>=0));
    assert(second_count+third_count===(mirrored?2*n:n));
    return {...row,mirrored,second_count,third_count};
}

export async function historyDirectory(core){
    const {rows}=await core.query(`SELECT b.number,b.batch,b.rows_verified n,b.backup_hash,b.page_id,
        b.tenant_id,b.owner_id,t.owner_id actor,w.last_number,
        b.published_at>=timestamptz '2026-12-27 00:00:00+00' recent,
        h.number IS NOT NULL AS split,h.second_count,h.third_count
        FROM veo_routing.calendar_batches b JOIN public.veo_tenants t ON t.id=b.tenant_id
        CROSS JOIN veo_routing.history_window w LEFT JOIN veo_routing.history_placement h ON h.number=b.number
        ORDER BY b.number`);
    return rows.map(withPlacement);
}

export function expectedHistory(directory,field){
    assert(['second_count','third_count'].includes(field));
    return directory.filter(row=>row[field]>0).map(row=>({batch:row.batch,n:row[field]}));
}
