import {SHARD_PROJECT} from '../../src/lib/veo-shard-history.mjs';
import {RESTORED_PROJECT} from './veo-restored-baseline.mjs';

export const placementTarget=350_000_000;
export function checkHost(sample){
    return Number.isFinite(sample.node_time_seconds) && Math.abs(Date.now()/1000-sample.node_time_seconds)<90
        && sample.node_memory_MemAvailable_bytes>=120*1048576 && sample.node_filesystem_avail_bytes>750*1048576
        && sample.node_load1>=0 && sample.node_load1<1 && sample.node_load5>=0 && sample.node_load5<1;
}
export async function historyHost(secondary){
    const project=secondary?SHARD_PROJECT:RESTORED_PROJECT;
    const secret=secondary?process.env.VEO_SHARD_02_SECRET_KEY:process.env.SUPABASE_SERVICE_ROLE_KEY;
    const result=await fetch('https://'+project+'.supabase.co/customer/v1/privileged/metrics',{
        signal:AbortSignal.timeout(10000),redirect:'error',cache:'no-store',
        headers:{Authorization:'Basic '+Buffer.from('service_role:'+secret).toString('base64')}});
    if(!result.ok)throw Error('Metrics unavailable');
    const data=await result.text(), sample={};
    if(data.length>5000000)throw Error('Metrics too large');
    for(const line of data.split('\n')){
        const match=/^(node_filesystem_avail_bytes|node_memory_MemAvailable_bytes|node_time_seconds|node_load1|node_load5)(?:\{([^}]*)\})?\s+([\d.eE+-]+)/.exec(line);
        if(!match || (match[1]==='node_filesystem_avail_bytes' && !match[2]?.includes('mountpoint="/data"')))continue;
        const value=Number(match[3]);
        if(!Number.isFinite(value)||Object.hasOwn(sample,match[1])||!match[2]?.includes('supabase_project_ref="'+project+'"'))
            throw Error('Unexpected host sample');
        sample[match[1]]=value;
    }
    return sample;
}
export function fitsOwner(bytes,encrypted,rows){
    // Include index splits, tuple overhead and a 5 MB reserve for concurrent growth.
    return [bytes,encrypted,rows].every(n=>Number.isSafeInteger(n)&&n>0) && rows<=10000 &&
        bytes+Math.ceil(encrypted*1.25)+rows*320+5000000<placementTarget;
}
