import {it,expect,vi} from 'vitest';
import {nextGroup,pack,prove} from './lib/packed-owner.mjs';
import {ownerHistoryLayout,requireOriginalHistory} from './lib/veo-second-database.mjs';

it('stops legacy transfers and refuses a partial reader installation',async()=>{
    const client=(packed,combined)=>({query:async()=>({rows:[{packed,combined}]})});
    await requireOriginalHistory(client(false,false));
    for(const pair of [[true,false],[false,true]])await expect(ownerHistoryLayout(client(...pair))).rejects.toThrow();
    await expect(requireOriginalHistory(client(true,true))).rejects.toThrow();
    const layout=await ownerHistoryLayout(client(true,true));
    expect(layout.records).toBe('veo_messages.history_all');
    expect(layout.bytes).toContain('history_blocks');
});
it('bounds group size, row count and peak space',()=>{
    const many=Array.from({length:12},()=>({n:10000}));
    expect(nextGroup(many,288000000).count).toBe(30000);
    expect(nextGroup(many.map(()=>({n:1})),288000000).count).toBe(4);
    expect(()=>nextGroup(many,326000000)).toThrow();
    expect(()=>nextGroup([],1)).toThrow();
});
it('never removes a source batch if the packed digest or count differs',async()=>{
    const g={n:3,digest:'digest',batch:'batch'};
    for(const result of [{n:2,proof:'digest'},{n:3,proof:'wrong'}]){
        const query=vi.fn().mockResolvedValueOnce({rows:[{n:3,proof:'digest'}]})
            .mockResolvedValueOnce({rowCount:2}).mockResolvedValueOnce({rows:[result]});
        await expect(pack({query},g)).rejects.toThrow();
        expect(query.mock.calls.some(([sql])=>sql.includes('DELETE'))).toBe(false);
    }
    await expect(prove({},g,'unknown')).rejects.toThrow();
});
