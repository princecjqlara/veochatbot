import {expect,it} from 'vitest';
import {historyCodec} from '../src/lib/veo-shard-history.mjs';
import {checkHost,fitsOwner} from './lib/veo-history-capacity.mjs';
import {groupHistory} from './lib/veo-calendar-handoff.mjs';

const codec=historyCodec({VEO_SHARD_02_DATA_KEY:Buffer.alloc(32,8).toString('base64url')});
const row=(page,key)=>({page_id:page,tenant:'tenant',fb:'123',event_key:key,
    line:JSON.stringify({event_key:key,status:'done',payload:{},page_id:page})});

it('pins each exact body and Page to one deterministic encrypted batch, including cleared legacy records',()=>{
    const rows=[row('a','1'),row('b','2'),row('a','3')];
    const groups=groupHistory(rows,codec);
    expect(groups.map(g=>g.length)).toEqual([2,1]);
    const original=rows.map(r=>r.id);
    groupHistory(rows,codec);
    expect(rows.map(r=>r.id)).toEqual(original);
    expect(rows[0].pointer.batch).not.toEqual(rows[1].pointer.batch);
    for(const r of rows)expect(codec.open(r.pointer,r.event_key,codec.seal(r.id,r.line))).toBe(r.line);
    rows[0].line+=' ';
    groupHistory(rows,codec);
    expect(rows[0].id).not.toEqual(original[0]);
    expect(rows[2].id).not.toEqual(original[2]);
    expect(rows[1].id).toEqual(original[1]);
    rows[2].tenant='other';
    expect(()=>groupHistory(rows,codec)).toThrow();
});

it('rejects unknown, stale or overloaded hosts and leaves room for indexes and continued writes',()=>{
    const host={node_time_seconds:Date.now()/1000,node_memory_MemAvailable_bytes:150000000,
        node_filesystem_avail_bytes:900000000,node_load1:0.2,node_load5:0.1};
    expect(checkHost(host)).toBe(true);
    for(const change of [{node_time_seconds:host.node_time_seconds-120},{node_load1:1},{node_load5:1},
        {node_memory_MemAvailable_bytes:120000000},{node_filesystem_avail_bytes:750*1048576}]){
        expect(checkHost({...host,...change})).toBe(false);
    }
    expect(fitsOwner(325000000,6000000,10000)).toBe(true);
    expect(fitsOwner(340000000,6000000,10000)).toBe(false);
    for(const n of [0,10001,-1,NaN])expect(fitsOwner(12345678,1000000,n)).toBe(false);
});
