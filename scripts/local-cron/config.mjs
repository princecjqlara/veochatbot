import path from 'node:path';
import fs from 'node:fs/promises';
import { readJson,writeJson,repo,PUBLIC_ORIGIN } from './shared.mjs';
export { readJson,writeJson,repo,PUBLIC_ORIGIN };
export const ROOT='D:/VEO-Local-Cron';
export const CONFIG=path.join(ROOT,'config.json');
export function validateConfig(c){
    if(c.kind!=='veo-local-cron-v1'||c.publicOrigin!==PUBLIC_ORIGIN||!c.project?.projectId?.startsWith('prj_')||c.project.projectName!=='veochatbot')throw Error('Existing VEO website/project identity required');
    if(!/^[a-f0-9-]{36}$/.test(c.instance||'')||!Number.isInteger(c.lockPort)||c.lockPort!==35552||!['https-vercel','loopback'].includes(c.mode))throw Error('Local scheduler identity required');
    if(typeof c.controlSecret!=='string'||!/^[a-f0-9]{64}$/.test(c.controlSecret)||!c.cronSecret||c.cronSecret.length<24)throw Error('Private cron/control credentials required');
    if(c.mode==='https-vercel'&&c.targetOrigin!==PUBLIC_ORIGIN)throw Error('Unexpected remote cron origin');
    if(c.mode==='loopback'&&c.targetOrigin!=='http://127.0.0.1:3220')throw Error('Unexpected local cron origin');
    return c;
}
export async function loadConfig(){
    if(await fs.realpath(ROOT)!==path.resolve(ROOT)||(await fs.lstat(ROOT)).isSymbolicLink())throw Error('Scheduler root must be a real private directory');
    if((await fs.lstat(CONFIG)).isSymbolicLink())throw Error('Scheduler config cannot be a link');return validateConfig(await readJson(CONFIG));
}
