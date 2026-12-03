import fs from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { randomBytes,randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ROOT,CONFIG,repo,PUBLIC_ORIGIN,readJson,writeJson,loadConfig,validateConfig,migrateOrigin } from './config.mjs';
import { validateJobs } from './core.mjs';
const args=process.argv.slice(2);if(args.some(arg=>!['--loopback','--enable','--disable','--relink'].includes(arg))||args.includes('--enable')&&args.includes('--disable'))throw Error('Use --loopback, --enable, --disable, or --relink');
const jobs=validateJobs(await readJson(path.join(repo,'scripts/local-cron/jobs.json')));
const vercel=await readJson(path.join(repo,'vercel.json'));if(vercel.crons?.length)throw Error('Remove Vercel schedules before configuring local cron');
await fs.mkdir(ROOT,{recursive:true});if(await fs.realpath(ROOT)!==path.resolve(ROOT)||(await fs.lstat(ROOT)).isSymbolicLink())throw Error('Cron directory must be real');
await new Promise((resolve,reject)=>{const child=spawn('icacls.exe',[path.resolve(ROOT),'/inheritance:r','/grant:r',process.env.USERNAME+':(OI)(CI)F','SYSTEM:(OI)(CI)F'],{windowsHide:true,stdio:'ignore'});child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(Error('Private cron directory ACL failed')));});
let c;try{c=migrateOrigin(await loadConfig({allowLegacyOrigin:true}));}catch(error){if(error.code!=='ENOENT')throw error;}
if(!c){
    const project=await readJson(path.join(repo,'.vercel/project.json')),env=parseEnv(await fs.readFile(path.join(repo,'.env.local'),'utf8'));
    c={kind:'veo-local-cron-v1',instance:randomUUID(),enabled:true,mode:'https-vercel',targetOrigin:PUBLIC_ORIGIN,publicOrigin:PUBLIC_ORIGIN,
        project,cronSecret:env.CRON_SECRET,secretSource:'existing .env.local; verified by the first job response',controlSecret:randomBytes(32).toString('hex'),
        lockPort:35552,maxConcurrent:2,created:new Date().toISOString()};
}
if(args.includes('--relink')){
    c.project=await readJson(path.join(repo,'.vercel/project.json'));
    const env=parseEnv(await fs.readFile(path.join(repo,'.env.local'),'utf8'));if(!env.CRON_SECRET)throw Error('The transferred project cron secret must be present in .env.local');c.cronSecret=env.CRON_SECRET;
}
if(args.includes('--loopback')){
    const production=await readJson('D:/VEO-Production/server.json');if(production.phase!=='production')throw Error('Local backend migration is not active');
    c.mode='loopback';c.targetOrigin=production.appOrigin;
}
if(args.includes('--enable'))c.enabled=true;if(args.includes('--disable'))c.enabled=false;
validateConfig(c);await writeJson(CONFIG,c);await writeJson(path.join(ROOT,'jobs.json'),jobs);
await fs.writeFile(path.join(ROOT,'node-executable.txt'),process.execPath+'\n');
await writeJson(path.join(ROOT,'configuration-status.json'),{at:new Date().toISOString(),configured:true,enabled:c.enabled,target:c.targetOrigin,schedules:jobs.jobs.length,
    vercelCronDefinitionsInSource:0,secretPrinted:false,liveProjectCronSettingsChanged:false});
console.log(JSON.stringify({configured:true,enabled:c.enabled,target:c.targetOrigin,schedules:jobs.jobs.length,credentials:path.join(ROOT,'config.json'),liveCronSettingsChanged:false}));
