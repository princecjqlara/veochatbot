import {RESTORED_PROJECT} from './veo-restored-baseline.mjs';
import {LEGACY_SOURCE_PROJECT,VEO_RECOVERY_PROJECT,VEO_TARGET_PROJECT} from './database-migration-safety.mjs';
import {SHARD_PROJECT} from '../../src/lib/veo-shard-history.mjs';
import {storageGate} from './veo-headroom.mjs';

// Read-only inspection before generating any owner identity or encryption key.
// Never reuse a fallback DATABASE_URL or forward URL options to node-postgres.
export const candidateKeys=['VEO_SHARD_03_PROJECT_REF','VEO_SHARD_03_DATABASE_POOLER_URL_5432'];
export function candidateOptions(env){
    const [ref,url]=candidateKeys.map(k=>env[k]);
    if(!/^[a-z]{20}$/.test(ref)||[RESTORED_PROJECT,SHARD_PROJECT,LEGACY_SOURCE_PROJECT,
        VEO_RECOVERY_PROJECT,VEO_TARGET_PROJECT].includes(ref)) throw Error('Separate database required');
    let target,password;
    try {
        target=new URL(url);
        password=decodeURIComponent(target.password);
    }catch{throw Error('Invalid session pooler configuration')}
    const host=target.hostname;
    if(!['postgresql:','postgres:'].includes(target.protocol)||target.port!=='5432'||target.pathname!=='/postgres'||
        !/^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(host)||target.username!=='postgres.'+ref||
        !password||target.hash||[...target.searchParams].some(([k,v])=>k!=='sslmode'||!['require','verify-full'].includes(v)))
        throw Error('Invalid session pooler configuration');
    return {host,port:5432,database:'postgres',user:target.username,password,ssl:{rejectUnauthorized:true,servername:host},
        connectionTimeoutMillis:10000,query_timeout:15000,application_name:'veo_candidate_readonly'};
}

export function candidateReport(row){
    const bytes=Number(row.bytes);
    const gate=storageGate(bytes);
    if(!gate.appBudgetBytes||row.read_only!==true)throw Error('Missing read-only measurement');
    const unused=row.public_tables===0&&row.existing_workspace===false&&row.other_schemas===0&&row.invalid_indexes===0;
    const weekReserve=7*28687258;
    const room=gate.optionalWorkRemainingBytes-weekReserve-1;
    return {unused,bytes,weekReserve,maximumAdditionalBytesAfterReserve:Math.max(0,room),
        canReviewPlacement:unused&&room>0,configuredForTraffic:false};
}
