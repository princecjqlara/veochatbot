import {it,expect} from 'vitest';
import {deploymentInventory} from './lib/veo-deployment.mjs';
const link={projectName:'veoworkspace2',projectId:'p',orgId:'o'};
const project={id:'p',accountId:'o',name:'veoworkspace2',paused:true};
it('distinguishes production keys from previews without exporting values',()=>{
    const result=deploymentInventory(link,project,[
        {key:'VEO_JAUCIAN_URL',target:['production'],value:'private-host'},
        {key:'VEO_JAUCIAN_SECRET',target:['preview'],value:'secret-value'}
    ],'22.x');
    expect(result.missing).toContain('FACEBOOK_APP_SECRET');
    expect(result.missing).toContain('VEO_JAUCIAN_SECRET');
    expect(result.missing).toContain('VEO_APPROVED_TELEGRAM_CHAT_IDS');
    expect(result.missing).toEqual(expect.arrayContaining(['VEO_SHARD_02_DATA_KEY','VEO_SHARD_02_READS',
        'VEO_SHARD_02_SECRET_KEY','VEO_SHARD_02_PROJECT_REF','VEO_SHARD_02_SUPABASE_URL']));
    expect(result.missing).not.toContain('VEO_JAUCIAN_URL');
    expect(JSON.stringify(result)).not.toMatch(/private-host|secret-value/);
    expect(result).toMatchObject({paused:true,requiredNamesPresent:false,valuesChecked:false});
    expect(()=>deploymentInventory(link,{...project,id:'other'},[],'22.x')).toThrow();
});
it('checks Node alignment and production-only sensitive shard keys independently of presence',()=>{
    const matching={...project,nodeVersion:'22.x'};
    const keys=deploymentInventory(link,matching,[],'22.x').missing;
    const envs=keys.map(key=>({key,target:['production'],type:'sensitive'}));
    expect(deploymentInventory(link,matching,envs,'22.x')).toMatchObject({
        metadataReady:true,valuesChecked:false,invalidShardSecrets:[],paused:true
    });
    expect(deploymentInventory(link,matching,envs,'26.x').metadataReady).toBe(false);
    envs.find(e=>e.key==='VEO_SHARD_02_SECRET_KEY').type='plain';
    envs.find(e=>e.key==='VEO_SHARD_02_DATA_KEY').target.push('preview');
    expect(deploymentInventory(link,matching,envs,'22.x')).toMatchObject({
        metadataReady:false,requiredNamesPresent:true,invalidShardSecrets:['VEO_SHARD_02_SECRET_KEY','VEO_SHARD_02_DATA_KEY']
    });
});
