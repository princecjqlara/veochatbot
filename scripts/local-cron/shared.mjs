import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID,timingSafeEqual } from 'node:crypto';
export const repo=path.resolve(import.meta.dirname,'../..');
export const PUBLIC_ORIGIN='https://veoworkspace2.vercel.app';
export const LEGACY_ORIGINS=['https://veoworkspace.vercel.app','https://veosystem.vercel.app','https://veochatbot.vercel.app','https://veochatbot-veo.vercel.app'];
export async function readJson(file){return JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));}
export async function writeJson(file,value){
    await fs.mkdir(path.dirname(file),{recursive:true});const temporary=file+'.'+randomUUID()+'.tmp';
    const handle=await fs.open(temporary,'wx',0o600);
    try{await handle.writeFile(JSON.stringify(value,null,2)+'\n');await handle.sync();}finally{await handle.close();}
    try{await fs.rename(temporary,file);}catch(error){await fs.unlink(temporary).catch(()=>{});throw error;}
}
export function matchesSecret(actual,expected){
    if(typeof actual!=='string'||actual.length>256)return false;
    const a=Buffer.from(actual),b=Buffer.from(expected);return a.length===b.length&&timingSafeEqual(a,b);
}
