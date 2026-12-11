import { PUBLIC_ORIGIN } from './config.mjs';
import { credential } from './credentials.mjs';
export function cloudCronState(match){
    if(!match.crons||!Array.isArray(match.crons.definitions))throw Error('Cloud scheduler state is unknown');
    const explicitlyDisabled=Number.isFinite(match.crons.disabledAt)&&match.crons.disabledAt>=(match.crons.enabledAt||0);
    return {id:match.id,name:match.name,accountId:match.accountId,cloudEnabled:!explicitlyDisabled&&match.crons.definitions.length>0,
        definitions:match.crons.definitions.map(({path,schedule})=>({path,schedule})),disabledAt:match.crons.disabledAt};
}
export async function projectStatus(project){
    const token=await credential();let until;
    for(let page=0;page<10;page++){
        const url=new URL('https://api.vercel.com/v9/projects');url.searchParams.set('teamId',project.orgId);url.searchParams.set('limit','100');if(until)url.searchParams.set('until',until);
        const response=await fetch(url,{headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(10000),redirect:'error'});
        if(!response.ok)throw Error('Vercel project verification unavailable ('+response.status+')');const data=await response.json();
        const match=data.projects?.find(p=>p.id===project.projectId&&p.name===project.projectName&&p.accountId===project.orgId);
        if(match)return cloudCronState(match);
        if(!data.projects?.length||!data.pagination?.next||data.pagination.next===until)break;until=data.pagination.next;
    }throw Error('Linked VEO project is not accessible. Relink the transferred project before enabling its scheduler.');
}
export async function preflight(c,{coordinator=false}={}){
    if(c.mode==='loopback')return {ready:true,reason:'local_production_target'};
    if(c.publicOrigin!==PUBLIC_ORIGIN||c.targetOrigin!==PUBLIC_ORIGIN)throw Error('Unexpected remote cron origin');
    let supported=false,response;
    if(coordinator){
        response=await fetch(PUBLIC_ORIGIN+'/api/cron/coordinator',{headers:{authorization:'Bearer '+c.cronSecret},signal:AbortSignal.timeout(10000),redirect:'manual',cache:'no-store'});
        if(response.ok){const value=await response.json();supported=value.protocol==='veo-cron-batch-v1'&&value.maxBatch===2;if(!supported)throw Error('Unknown coordinator protocol');}
        else if(response.status!==404){await response.body?.cancel();return {ready:false,reason:'COORDINATOR_UNAVAILABLE',httpStatus:response.status};}
        else await response.body?.cancel();
    }
    if(!supported){response=await fetch(PUBLIC_ORIGIN+'/api/auth/providers',{signal:AbortSignal.timeout(10000),redirect:'manual'});await response.body?.cancel();}
    if(!response.ok)return {ready:false,reason:response.headers.get('x-vercel-error')||'AUTH_ENDPOINT_UNAVAILABLE',httpStatus:response.status};
    const cloud=await projectStatus(c.project);
    if(!await verifyDomain(c.project,PUBLIC_ORIGIN))return {ready:false,reason:'PROJECT_DOMAIN_MISMATCH'};
    if(cloud.cloudEnabled)return {ready:false,reason:'VERCEL_CRONS_STILL_ENABLED',cloudSchedules:cloud.definitions.length};
    return {ready:true,reason:'external_scheduler_verified',cloudSchedules:0,...(coordinator?{coordinator:supported}:{})};
}
export async function verifyDomain(project,origin){
    const token=await credential();let until;
    for(let page=0;page<10;page++){
        const url=new URL('https://api.vercel.com/v9/projects/'+encodeURIComponent(project.projectId)+'/domains');
        url.searchParams.set('teamId',project.orgId);url.searchParams.set('limit','100');if(until)url.searchParams.set('until',String(until));
        const response=await fetch(url,{headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(10000),redirect:'error'});
        if(!response.ok)throw Error('Vercel project domain verification unavailable ('+response.status+')');
        const data=await response.json();
        if(data.domains?.some(domain=>domain.name===new URL(origin).hostname&&!domain.redirect&&!domain.gitBranch&&!domain.customEnvironmentId))return true;
        if(!data.domains?.length||!data.pagination?.next||data.pagination.next===until)break;until=data.pagination.next;
    }return false;
}
