import fs from 'node:fs';
import {credential} from './local-cron/credentials.mjs';
import {deploymentInventory} from './lib/veo-deployment.mjs';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

export async function verifyDeployment(options) {
    const project=JSON.parse(fs.readFileSync('.vercel/project.json','utf8'));
    const engine=JSON.parse(fs.readFileSync('package.json','utf8')).engines.node;
    const token=await credential();
    async function get(version,path='') {
        const url=new URL('https://api.vercel.com/'+version+'/projects/'+encodeURIComponent(project.projectId)+path);
        url.searchParams.set('teamId',project.orgId);
        if(path)url.searchParams.set('decrypt','false');
        const response=await fetch(url,{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(12000)});
        if(!response.ok)throw Error('Unavailable');
        return response.json();
    }
    const [current,environment]=await Promise.all([get('v9'),get('v10','/env')]);
    return deploymentInventory(project,current,environment.envs,engine,options);
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)try {
    const {values}=parseArgs({options:{'three-peer':{type:'boolean'}}});
    const result=await verifyDeployment({threePeer:values['three-peer']});
    console.log(JSON.stringify(result,null,2));
    if(!result.metadataReady)process.exitCode=1;
} catch {
    console.error('Vercel production metadata could not be verified.');
    process.exitCode=1;
}
