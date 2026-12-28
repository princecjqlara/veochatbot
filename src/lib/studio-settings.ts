import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import type {VideoDb} from './video-project';

export const studioDefault='https://tuavscrqwonmydakzrxl.supabase.co/functions/v1/studio';
export type Connection={url:string;key:string};
export type StudioRow={tenant_id:string;revision:number;updated_at:string;sealed:string;url:string};
export class StudioConfigError extends Error {}

export function studioUrl(input:unknown){
    const url=typeof input==='string'?input.trim().replace(/\/$/,''):'';
    // Only hosted Studio functions. Never follow redirects or substitute arbitrary API paths.
    if(!/^https:\/\/[a-z0-9]{20}\.supabase\.co\/functions\/v1\/studio$/.test(url))
        throw new StudioConfigError('Enter the HTTPS Supabase Studio function URL.');
    return url;
}
export function studioKey(input:unknown){
    if(typeof input!=='string'||!/^[-a-zA-Z0-9._~+/=]{24,2048}$/.test(input.trim()))
        throw new StudioConfigError('Enter a valid Studio API key.');
    return input.trim();
}
function encryptionKey(){
    const secret=process.env.NEXTAUTH_SECRET;
    if(!secret||secret.length<32)throw Error('Studio encryption configuration missing');
    return createHash('sha256').update('veo-studio-credential:v1:').update(secret).digest();
}
function context(tenant:string,url:string,revision:number){return Buffer.from(JSON.stringify([tenant,url,revision]));}
export function sealStudio(tenant:string,revision:number,connection:Connection){
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',encryptionKey(),iv);
    cipher.setAAD(context(tenant,studioUrl(connection.url),revision));
    const body=Buffer.concat([cipher.update(studioKey(connection.key),'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),body]).toString('base64url');
}
export function openStudio(row:StudioRow):Connection{
    const data=Buffer.from(row.sealed,'base64url'),url=studioUrl(row.url);
    const cipher=createDecipheriv('aes-256-gcm',encryptionKey(),data.subarray(0,12));
    cipher.setAAD(context(row.tenant_id,url,row.revision));cipher.setAuthTag(data.subarray(12,28));
    return {url,key:studioKey(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8'))};
}
export async function readStudio(db:VideoDb,tenant:string){
    const {data,error}=await db.from('veo_studio_connections').select('tenant_id,revision,updated_at,url,sealed')
        .eq('tenant_id',tenant).maybeSingle();
    if(error||(data&&data.tenant_id!==tenant))throw Error('Studio settings unavailable');
    return data as StudioRow|null;
}
export async function studioForPage(db:VideoDb,page:string,tenant?:string){
    if(!tenant){
        const res=await db.from('pages').select('veo_tenant_id').eq('id',page).eq('veo_enabled',true).single();
        if(res.error||!res.data?.veo_tenant_id)throw Error('Verify Studio Page');
        tenant=res.data.veo_tenant_id;
    }
    const row=await readStudio(db,tenant!);
    return row?openStudio(row):undefined;
}
const required=['create_project','add_reference','create_script','revise_script','create_session','get_assets','import_assets','create_video','revise_video','upload_deliverables'];
export async function checkStudio({url,key}:Connection){
    const res=await fetch(studioUrl(url)+'/capabilities',{method:'GET',headers:{Authorization:'Bearer '+studioKey(key)},
        redirect:'error',signal:AbortSignal.timeout(12000),cache:'no-store'});
    if(!res.ok)throw new StudioConfigError('Studio rejected the connection (HTTP '+res.status+'). Check the URL and key.');
    const c=await res.json();
    if(!Array.isArray(c.actions)||!required.every(a=>c.actions.includes(a))||typeof c.version!=='string'||!/^\d+\.\d+\.\d+([-.][a-z0-9.-]+)?$/i.test(c.version))
        throw new StudioConfigError('This API lacks required Studio jobs or version information.');
    return {version:c.version,online:c.online===true,videoReady:c.runtime?.videoReady===true,scriptReady:c.runtime?.scriptPromptAvailable===true,actions:c.actions.length};
}
