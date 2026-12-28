const essentials = ['NEXTAUTH_URL','NEXTAUTH_SECRET','CRON_SECRET','VEO_DATABASE_PROJECT_REF','VEO_PAGE_SCOPE_ENFORCED',
    'VEO_WORKSPACE_ENABLED','NEXT_PUBLIC_SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','NEXT_PUBLIC_SUPABASE_ANON_KEY',
    'FACEBOOK_APP_SECRET','FACEBOOK_CLIENT_ID','FACEBOOK_CLIENT_SECRET','FACEBOOK_WEBHOOK_VERIFY_TOKEN','OPENROUTER_API_KEY',
    'VEO_CHATBOT_ENABLED','VEO_JAUCIAN_URL','VEO_JAUCIAN_SECRET','VEO_APPROVED_TELEGRAM_CHAT_IDS',
    // Published history has no remaining Core body. Production readers must
    // be configured even when routing of new messages remains disabled.
    'VEO_SHARD_02_READS','VEO_SHARD_02_PROJECT_REF','VEO_SHARD_02_SUPABASE_URL',
    'VEO_SHARD_02_SECRET_KEY','VEO_SHARD_02_DATA_KEY',
    'VEO_CUSTOMER_SHARDS_ENABLED','VEO_CONVERSATION_ROUTING','VEO_AUTOMATIC_EVENT_ARCHIVE',
    'VEO_ENFORCE_PAGE_RUNTIME_SCOPE','VEO_DATABASE_RECOVERY_MODE'];
const privateShardKeys=['VEO_SHARD_02_SECRET_KEY','VEO_SHARD_02_DATA_KEY'];
const thirdPrivateKeys=['VEO_SHARD_03_SECRET_KEY','VEO_SHARD_03_DATA_KEY'];
const thirdReader=['VEO_SHARD_03_READS','VEO_SHARD_03_PROJECT_REF','VEO_SHARD_03_SUPABASE_URL',...thirdPrivateKeys];

// No values, encrypted fields, domains, account names or project IDs in reports.
export function deploymentInventory(link,project,envs,engine,{threePeer=false}={}) {
    if (link.projectName!=='veoworkspace2' || !link.projectId || !link.orgId || project.id!==link.projectId ||
        project.name!==link.projectName || project.accountId!==link.orgId || !Array.isArray(envs))
        throw Error('Vercel project identity unavailable');
    const production=new Set(envs.filter(item=>Array.isArray(item.target)&&item.target.includes('production')&&!item.gitBranch)
        .map(item=>item.key));
    // Older rehearsals can precede DB3 setup. Once DB3 serves history, both
    // readers are required even if inbound conversation routing stays closed.
    const required=threePeer?[...essentials,...thirdReader]:essentials;
    const secrets=threePeer?[...privateShardKeys,...thirdPrivateKeys]:privateShardKeys;
    const missing=required.filter(key=>!production.has(key));
    const invalidShardSecrets=secrets.filter(key=>{
        const matches=envs.filter(item=>item.key===key && item.target?.includes('production') && !item.gitBranch);
        return matches.length!==1 || matches[0].type!=='sensitive' || matches[0].target.length!==1;
    });
    const nodeAligned=Boolean(engine && project.nodeVersion===engine);
    return {...(threePeer?{threePeerCheck:true}:{}),paused:project.paused===true,projectNode:project.nodeVersion,packageNode:engine,
        nodeAligned,invalidShardSecrets,metadataReady:nodeAligned && !invalidShardSecrets.length && !missing.length,
        productionKeyCount:production.size,missing,requiredNamesPresent:missing.length===0,valuesChecked:false};
}
