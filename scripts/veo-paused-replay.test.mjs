import {beforeAll,expect,it} from 'vitest';
import {offlineReplay} from './lib/veo-paused-replay.mjs';

const stamp=Date.parse('2026-01-10T01:00:00Z');
function sample({outbound=false,at=stamp,message={},entry={},row={}}={}){
    const event={sender:{id:outbound?'111':'222'},recipient:{id:outbound?'222':'111'},
        timestamp:at,message:{mid:'m_test',text:'hello',...message}};
    const payload={object:'page',entry:[{id:'111',messaging:[event],...entry}]};
    return {fb:'111',peer:'222',event_key:'111:messaging:m_test',page_id:'page',
        contact:{id:'contact',last_inbound_at:new Date(at).toISOString()},
        original:JSON.stringify({payload}),occurred_at:new Date(at).toISOString(),...row};
}
let replay;
beforeAll(async()=>{replay=await offlineReplay()});
it('plans only the allowed historical actions and preserves stop intent',async()=>{
    const plan=await replay.plan([sample({message:{text:'stop'}}),
        sample({outbound:true,message:{is_echo:true,app_id:'4'}})]);
    expect(plan[0].name).toBe('record_contact_ad_event');
    expect(plan[0].stop).toMatchObject({status:'stopped',stop_reason:'opt_out'});
    expect(plan[1].name).toBe('mark_conversion_source_dirty');
});
it('rejects a recent message, an omitted contact, ambiguous data, a stage change or human takeover',async()=>{
    for(const row of [sample({at:Date.now()}),sample({row:{contact:null}}),sample({entry:{standby:[]}}),
        sample({row:{peer:'333'}}),sample({outbound:true,message:{is_echo:true,app_id:'4',text:'Lead stage set to Qualified'}}),
        sample({outbound:true,message:{is_echo:true}})]){
        await expect(replay.plan([row])).rejects.toThrow();
    }
});
