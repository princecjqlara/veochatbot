import fs from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { ROOT, repo, runtime, writeJson } from './runtime-common.mjs';
const c=await runtime(),env=parseEnv((await fs.readFile(path.join(repo,'.env.local'),'utf8')).replace(/^\uFEFF/,''));
const values=[c.pgPassword,c.restPassword,c.listenerPassword,c.jwtSecret,c.storageSecret,c.controlSecret,
    ...Object.entries(env).filter(([key,value])=>value.length>12&&/SECRET|TOKEN|SERVICE_ROLE|DATABASE_URL|API_KEY/.test(key)).map(([,value])=>value)];
let files=0;async function scan(directory){for(const entry of await fs.readdir(directory,{withFileTypes:true})){const file=path.join(directory,entry.name);if(entry.isSymbolicLink())throw Error('Unexpected artifact link');if(entry.isDirectory()){await scan(file);continue;}if(!/\.(js|json|html|map)$/.test(file))continue;const content=await fs.readFile(file,'utf8');for(const value of values)if(content.includes(value)||content.includes(encodeURIComponent(value)))throw Error('Private credential detected in public artifact: '+entry.name);files++;}}
await scan(path.join(repo,'.next-laptop-production/static'));
const report={at:new Date().toISOString(),passed:true,filesScanned:files,privateCredentialsExposed:0,instance:c.instance};
await writeJson(path.join(ROOT,'evidence/public-artifact-scan.json'),report);console.log(JSON.stringify(report));
