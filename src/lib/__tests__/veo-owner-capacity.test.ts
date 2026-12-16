import {afterEach,expect,it,vi} from 'vitest';
import {readOwnerCapacity,readStandbyCapacity} from '../veo-owner-capacity.mjs';
import {SHARD_PROJECT} from '../veo-shard-history.mjs';
const env={...process.env,VEO_SHARD_02_PROJECT_REF:SHARD_PROJECT,VEO_SHARD_02_SUPABASE_URL:'https://'+SHARD_PROJECT+'.supabase.co',VEO_SHARD_02_SECRET_KEY:'test'};
const now=Math.floor(Date.now()/1000);
const tag='supabase_project_ref="'+SHARD_PROJECT+'"';
const disk=['node_filesystem_avail_bytes{mountpoint="/data",'+tag+'} 1e9',
    'node_filesystem_size_bytes{mountpoint="/data",'+tag+'} 2e9','node_time_seconds{'+tag+'} '+now].join('\n');
afterEach(()=>vi.unstubAllGlobals());
it('never falls back to Database 2 when the standby identity is missing or incorrect',async()=>{
    const fetcher=mock();
    for(const ref of [undefined,SHARD_PROJECT]){
        await expect(readStandbyCapacity({...env,VEO_SHARD_03_PROJECT_REF:ref,
            VEO_SHARD_03_SUPABASE_URL:env.VEO_SHARD_02_SUPABASE_URL,VEO_SHARD_03_SECRET_KEY:'test'})).rejects.toThrow();
    }
    expect(fetcher).not.toHaveBeenCalled();
});
function mock(body=disk,stamp=now){
    const fetcher=vi.fn().mockResolvedValueOnce(Response.json({database_bytes:288000000,sample_epoch:stamp}))
        .mockResolvedValueOnce(new Response(body));
    vi.stubGlobal('fetch',fetcher);
    return fetcher;
}
it('only measures the pinned history host',async()=>{
    const fetcher=mock();
    await expect(readOwnerCapacity({...env,VEO_SHARD_02_SUPABASE_URL:'https://other.test'})).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    expect(await readOwnerCapacity(env)).toEqual({available:true,database_bytes:288000000,disk_available_bytes:1e9,disk_size_bytes:2e9,sample_epoch:now});
});
it('rejects stale samples, conflicting disks and unrelated projects',async()=>{
    for(const body of [disk+'\n'+disk,disk.replace(tag,'other="test"'),disk.replace('1e9','3e9'),disk.replace(String(now),String(now-200))]){
        mock(body);
        await expect(readOwnerCapacity(env)).rejects.toThrow();
    }
    mock(disk,now-200);
    await expect(readOwnerCapacity(env)).rejects.toThrow();
});
