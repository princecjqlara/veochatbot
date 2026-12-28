import {join} from 'node:path';
import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {daily} from './controller.mjs';
import {measure} from './measure.mjs';
import {RESTORED_PROJECT} from '../lib/veo-restored-baseline.mjs';

const dir=join(process.env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT,'three-peer');
const last=join(dir,'latest.json');
const attempt=join(dir,'status.json');
function publish(path,value){
    const temp=path+'.new';
    writeFileSync(temp,JSON.stringify(value,null,2),{mode:0o600});
    renameSync(temp,path);
}
let phase='start';
try{
    assert.equal(process.argv.length,2);
    mkdirSync(dir,{recursive:true});
    const previous=existsSync(last)?JSON.parse(readFileSync(last,'utf8')):null;
    publish(attempt,{state:'running',startedAt:new Date().toISOString(),serving:false});
    phase='measure';
    const input=await measure({scheduled:true});
    phase='plan';
    const {status,proposal,worklist}=daily(input,previous);
    phase='publish';
    publish(join(dir,'candidate.json'),proposal);
    publish(join(dir,'worklist.json'),worklist);
    publish(last,status);
    // Retry failed rehearsals independently of the read-only report. Rehearse
    // at most weekly after success. Never open a production transfer client.
    const proof=join(dir,'rehearsal.json');
    const prior=existsSync(proof)?JSON.parse(readFileSync(proof,'utf8')):null;
    const age=Date.now()-Date.parse(prior?.checkedAt);
    if(!prior?.syntheticSingleCopy||prior.planId!==status.planId||!Number.isFinite(age)||
        age<0||age>=7*86400000||prior.tables!==status.catalog.tables.total){
        phase='schema_rehearsal';
        const {loadSchema,rehearse}=await import('./rehearse.mjs');
        const schema=await loadSchema();
        assert(schema.tables.length===status.catalog.tables.total&&!schema.warnings.unsupportedTypes);
        const check=await rehearse(schema,input.prepared,status.reviewFirst);
        assert(check.syntheticSingleCopy&&!check.serving);
        publish(proof,{...check,checkedAt:new Date().toISOString()});
    }
    publish(attempt,status);
    console.log('Placement measurement complete. No application routes changed.');
}catch(e){
    const failure={state:'failed',phase:e.phase||phase,checkedAt:new Date().toISOString(),serving:false};
    publish(attempt,failure);
    console.error(failure);
    process.exitCode=1;
}
