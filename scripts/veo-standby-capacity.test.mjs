import test from 'node:test';
import assert from 'node:assert/strict';
import {standbyScenario} from './lib/veo-standby-capacity.mjs';

const rate=28687258;
const host=bytes=>({bytes,growth:{stress_daily_bytes:rate}});
const active=[host(336762547),host(287856307)];
const sample={available:true,database_bytes:11450035,disk_available_bytes:1e9,disk_size_bytes:2e9};
test('reserves seven busy days on all three hosts and keeps each below 400 MB',()=>{
    const result=standbyScenario(active,sample,rate);
    assert.equal(result.activeReductionBytes,226240468);
    assert.equal(result.standbyRoomAfterReserveBytes,187739158);
    assert.equal(result.shortfallAtEqualSizeBytes,38501310);
    assert.equal(result.diskPressure,false);
});
test('unused space on one active host cannot cancel pressure on another',()=>{
    const result=standbyScenario([host(1),host(350000000)],{...sample,disk_available_bytes:6e8},rate);
    assert.equal(result.activeReductionBytes,150810807);
    assert.equal(result.diskPressure,true);
});
test('missing growth, invalid disk data and unavailable measurements fail closed',()=>{
    assert.throws(()=>standbyScenario([active[0],{}],sample,rate));
    for(const patch of [{available:false},{disk_available_bytes:3e9},{database_bytes:0}]){
        assert.throws(()=>standbyScenario(active,{...sample,...patch},rate));
    }
});
