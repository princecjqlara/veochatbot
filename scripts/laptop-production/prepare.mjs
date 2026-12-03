import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes,randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ROOT,repo,PUBLIC_ORIGIN,PROJECT,readJson,writeJson,validateConfig,buildEdgeConfig,loadConfig } from './config.mjs';
import { validateSchedule } from './scheduler.mjs';

await fs.mkdir(ROOT,{recursive:true});
if(await fs.realpath(ROOT)!==path.resolve(ROOT)||(await fs.lstat(ROOT)).isSymbolicLink())throw Error('Production preparation root must be a real directory');
await new Promise((resolve,reject)=>{const child=spawn('icacls.exe',[path.resolve(ROOT),'/inheritance:r','/grant:r',process.env.USERNAME+':(OI)(CI)F','SYSTEM:(OI)(CI)F'],{windowsHide:true,stdio:'ignore'});child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(Error('Private preparation directory ACL failed')));});
const project=await readJson(path.join(repo,'.vercel/project.json'));
if(project.projectId!==PROJECT.projectId||project.orgId!==PROJECT.orgId)throw Error('Existing Vercel project identity differs');
let c;
try{c=await loadConfig();}
catch(error){if(error.code!=='ENOENT')throw error;c={kind:'veo-laptop-production-v1',instance:randomUUID(),phase:'preparation',publicOrigin:PUBLIC_ORIGIN,project:PROJECT,
    appOrigin:'http://127.0.0.1:3220',gatewayPort:3221,maxConnections:32,originSecrets:[randomBytes(32).toString('hex')],
    tunnelOrigin:null,destinationLaptop:null,created:new Date().toISOString()};await writeJson(path.join(ROOT,'server.json'),c);}
const args=process.argv.slice(2);for(const arg of args)if(!arg.startsWith('--tunnel='))throw Error('Unsupported option');
if(c.phase!=='preparation')throw Error('Preparation refuses to rewrite an activated staging or production package');
const tunnel=args.find(arg=>arg.startsWith('--tunnel='))?.slice(9);
if(tunnel){c={...c,tunnelOrigin:tunnel};buildEdgeConfig(c);await writeJson(path.join(ROOT,'server.json'),c);}
const jobs=await readJson(path.join(repo,'scripts/local-cron/jobs.json'));
try{validateSchedule(await readJson(path.join(ROOT,'scheduler.json')));}
catch(error){if(error.code!=='ENOENT')throw error;await writeJson(path.join(ROOT,'scheduler.json'),{kind:'veo-laptop-scheduler-v1',enabled:false,maxConcurrent:1,
    jobs:jobs.jobs.map(job=>({...job,enabled:false,timeoutSeconds:Math.min(job.timeoutSeconds,300)})),databaseJobsEnabled:false});}
const edge=path.join(ROOT,'vercel-edge');await fs.mkdir(path.join(edge,'.vercel/output/static'),{recursive:true});
await writeJson(path.join(edge,'.vercel/project.json'),project);
await writeJson(path.join(edge,'vercel.json'),{version:2,framework:null,buildCommand:null,installCommand:null,outputDirectory:null,crons:[]});
await writeJson(path.join(edge,'package.json'),{name:'veo-laptop-edge',private:true,version:'1.0.0'});
if(c.tunnelOrigin)await writeJson(path.join(edge,'.vercel/output/config.json'),buildEdgeConfig(c));
await writeJson(path.join(edge,'routing-template.json'),buildEdgeConfig({...c,tunnelOrigin:'https://configure-a-stable-tunnel.example.com'}));
await writeJson(path.join(ROOT,'preparation.json'),{at:new Date().toISOString(),publicOrigin:c.publicOrigin,project:PROJECT,phase:c.phase,originSecretPrepared:true,
    destinationConfirmed:Boolean(c.destinationLaptop),stableTunnelConfigured:Boolean(c.tunnelOrigin),edgeOutputReady:Boolean(c.tunnelOrigin),
    sourceDatabaseWrites:0,productionEnvironmentChanges:0,deployed:false,schedulerEnabled:false,
    requiredVercelSecret:'VEO_LAPTOP_ORIGIN_SECRET',secretLocation:'server.json: originSecrets[0]',edgeDirectory:edge});
console.log(JSON.stringify({prepared:true,directory:ROOT,publicOrigin:c.publicOrigin,phase:c.phase,tunnelConfigured:Boolean(c.tunnelOrigin),deployed:false}));
