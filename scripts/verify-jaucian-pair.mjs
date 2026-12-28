// Metadata only for both projects. Does not retrieve secret values, deploy or invoke a worker.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {credential} from './local-cron/credentials.mjs';
import {verifyDeployment} from './verify-veo-vercel.mjs';

const required=['VEO_WORKSPACE_URL','VEO_WORKSPACE_ENABLED','VEO_WORKSPACE_TENANT_ID',
    'VEO_WORKSPACE_LAUNCH_AT','ALLOWED_CHAT_IDS','VEO_JAUCIAN_ORIGIN','VEO_DELIVERY_PAUSED',
    'VEO_JAUCIAN_SECRET','TELEGRAM_BOT_TOKEN','TELEGRAM_WEBHOOK_SECRET','SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY','SUPABASE_DB_URL','INSIGHTS_API_KEY'];
const secrets=new Set(['VEO_JAUCIAN_SECRET','TELEGRAM_BOT_TOKEN','TELEGRAM_WEBHOOK_SECRET',
    'SUPABASE_SERVICE_ROLE_KEY','SUPABASE_DB_URL','INSIGHTS_API_KEY']);
const readLink=root=>JSON.parse(fs.readFileSync(root+'/.vercel/project.json','utf8'));
const privateSetting=entry=>entry.type==='sensitive' && entry.target.length===1 && !entry.gitBranch;
try {
    const app=readLink('.'),bot=readLink('../../SENIOR MANAGER');
    assert(app.projectName==='veoworkspace2' && bot.projectName==='veo-jaucian2' &&
        bot.orgId===app.orgId && bot.projectId && app.projectId!==bot.projectId);
    const veo=await verifyDeployment();
    const token=await credential();
    async function get(link,v,path=''){
        const url=new URL('https://api.vercel.com/v'+v+'/projects/'+encodeURIComponent(link.projectId)+path);
        url.searchParams.set('teamId',app.orgId);
        if(path==='/env')url.searchParams.set('decrypt','false');
        const r=await fetch(url,{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(12000)});
        assert(r.ok);
        return r.json();
    }
    const [project,botVars,appVars,domainList]=await Promise.all([
        get(bot,9),get(bot,10,'/env'),get(app,10,'/env'),get(bot,9,'/domains')
    ]);
    assert(project.name===bot.projectName && project.accountId===app.orgId && project.id===bot.projectId);
    const verifiedDomain=domainList.domains.some(d=>d.name==='veo-jaucian2.vercel.app' && d.verified && !d.gitBranch && !d.redirect);
    const production=vars=>vars.envs.filter(e=>e.target?.includes('production') && !e.gitBranch);
    const botSettings=production(botVars);
    const missing=required.filter(key=>botSettings.filter(e=>e.key===key).length!==1);
    const invalidSecrets=botSettings.filter(e=>secrets.has(e.key)&&!privateSetting(e)).map(e=>e.key);
    const bridge=production(appVars).filter(e=>e.key==='VEO_JAUCIAN_SECRET');
    const bridgeProtected=bridge.length===1 && privateSetting(bridge[0]);
    const gate=project.buildCommand==='uv run --frozen python validate_project.py';
    const metadataReady=veo.metadataReady && verifiedDomain && gate && bridgeProtected && !missing.length && !invalidSecrets.length;
    const botDeployed=Boolean(project.targets?.production);
    const botBuildReady=botDeployed && project.targets.production.readyState==='READY';
    const canTestPausedDirectory=metadataReady && botBuildReady && veo.paused;
    console.log(JSON.stringify({sameTeam:true,veoPaused:veo.paused,veoMetadataReady:veo.metadataReady,
        botDeployed,botBuildReady,canTestPausedDirectory,verifiedDomain,gate,bridgeProtected,
        missing,invalidSecrets,metadataReady,valuesChecked:false},null,2));
    if(!metadataReady||!botBuildReady)process.exitCode=2;
} catch {
    console.error('Could not verify both linked projects. No changes were made.');
    process.exitCode=1;
}
