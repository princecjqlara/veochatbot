import {SHARD_OWNER,SHARD_PROJECT,THIRD_HISTORY_OWNER,thirdHistoryProject} from './veo-shard-history.mjs';

export async function readOwnerCapacity(env=process.env,signal=AbortSignal.timeout(8000)){
    return measure(env,signal,SHARD_PROJECT,SHARD_OWNER,'VEO_SHARD_02_');
}

// Keep standby observations separate from Database 2's admission checks.
export async function readStandbyCapacity(env=process.env,signal=AbortSignal.timeout(8000)){
    return measure(env,signal,thirdHistoryProject(env),THIRD_HISTORY_OWNER,'VEO_SHARD_03_');
}

async function measure(env,signal,project,owner,prefix){
    const base='https://'+project+'.supabase.co';
    const secret=env[prefix+'SECRET_KEY'];
    if(env[prefix+'PROJECT_REF']!==project || env[prefix+'SUPABASE_URL']!==base || !secret)
        throw Error('History owner not configured');
    const options={redirect:'error',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])};
    const [db,disk]=await Promise.all([
        fetch(base+'/rest/v1/rpc/veo_history_capacity',{...options,method:'POST',
            headers:{apikey:secret,'Content-Type':'application/json'},body:JSON.stringify({p_owner:owner})}),
        fetch(base+'/customer/v1/privileged/metrics',{...options,
            headers:{Authorization:'Basic '+Buffer.from('service_role:'+secret).toString('base64')}})
    ]);
    if(!db.ok||!disk.ok)throw Error('History measurements unavailable');
    const [sample,body]=await Promise.all([db.json(),disk.text()]);
    if(body.length>5000000)throw Error('Invalid history measurement');
    const values=new Map();
    for(const line of body.split('\n')){
        const match=/^(node_filesystem_(?:avail|size)_bytes|node_time_seconds)\{([^}]*)\}\s+([\d.eE+-]+)(?:\s|$)/.exec(line);
        if(!match || (match[1]!=='node_time_seconds'&&!/(?:^|,)mountpoint="\/data"(?:,|$)/.test(match[2])))continue;
        if(values.has(match[1])||!match[2].split(',').includes('supabase_project_ref="'+project+'"'))
            throw Error('Ambiguous history measurement');
        values.set(match[1],Number(match[3]));
    }
    const free=values.get('node_filesystem_avail_bytes'),size=values.get('node_filesystem_size_bytes');
    const hostTime=values.get('node_time_seconds'), now=Date.now()/1000;
    if(!Number.isSafeInteger(sample?.database_bytes)||sample.database_bytes<=0 ||
        !Number.isSafeInteger(free)||!Number.isSafeInteger(size)||free<0||size<=0||free>size ||
        ![hostTime,sample.sample_epoch].every(t=>Number.isFinite(t)&&t>=now-150&&t<=now+30))
        throw Error('Incomplete history measurement');
    return {available:true,database_bytes:sample.database_bytes,disk_available_bytes:free,disk_size_bytes:size,
        sample_epoch:Math.floor(Math.min(sample.sample_epoch,hostTime))};
}
