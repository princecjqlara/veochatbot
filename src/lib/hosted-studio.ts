import {createHash} from 'node:crypto';
import {customerScript} from './studio-client';
import {reviewPrompt, type StudioReview} from './studio-review';
import {creativeDetails,type VideoDb} from './video-project';
import {studioForPage,checkStudio,readStudio,openStudio,type Connection} from './studio-settings';

export const digest=(value:string)=>createHash('sha256').update(value,'utf8').digest('hex');
export class Pending extends Error {}
export class Held extends Error {}
export function ensure(ok:unknown,reason:string):asserts ok {
    if(!ok) throw new Held(reason);
}
export const validId=(id:unknown):id is string=>typeof id==='string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id);
export type Binding={project:string;session:string;scriptId:string};
type Body=Record<string,unknown>;
type Receipt={jobId:string;projectId:string;action:string;requestId:string;status:string;result?:Record<string,any>};
async function api(path:string,body?:Body,connection?:Connection) {
    const base=new URL(connection?.url||process.env.VEO_VIDEO_API_URL||'');
    const key=connection?.key||process.env.VEO_VIDEO_API_KEY;
    ensure(key && base.protocol==='https:'&&!base.search&&!base.hash&&!base.username&&!base.password,'Check Studio credentials and HTTPS URL.');
    const data=body?JSON.stringify(body):undefined;
    ensure(!data||Buffer.byteLength(data)<=90000,'Studio request exceeds 90 KB.');
    const res=await fetch(base.href.replace(/\/$/,'')+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
        body:data,redirect:'error',signal:AbortSignal.timeout(20000),cache:'no-store'});
    if(res.status===429||res.status>=500)throw Error('Studio unavailable');
    ensure(res.ok,'Check Studio '+(body?.action||'receipt')+' (HTTP '+res.status+').');
    return res.json();
}
export async function hostedHealth(pages?:string[]):Promise<{version:string;videoReady:boolean}> {
    if(pages){
        const {getSupabaseAdmin}=await import('./supabase');
        const db=getSupabaseAdmin();
        const results=[];
        if(!pages.length){
            const list=await db.from('veo_tenants').select('id').limit(2);
            ensure(!list.error&&list.data?.length===1,'Configure an explicit Page for this worker.');
            const row=await readStudio(db,list.data[0].id);
            ensure(row,'Save the Studio connection in Owner Settings.');
            results.push(await checkStudio(openStudio(row)));
        }else{
            const connections=await Promise.all(pages.map(page=>studioForPage(db,page)));
            for(const c of connections){
                if(c)results.push(await checkStudio(c));
                else if(!process.env.VEO_VIDEO_API_KEY)throw Error('Save Studio credentials for this Page.');
            }
            if(connections.some(c=>!c))results.push({...await hostedHealth(),online:true,scriptReady:true});
        }
        ensure(results.every(r=>r.online&&r.scriptReady),'Studio worker or scripting unavailable.');
        return {version:results[0].version,videoReady:results.every(r=>r.videoReady)};
    }
    const c=await api('/capabilities');
    ensure(c.online&&c.runtime?.scriptPromptAvailable&&['create_project','add_reference','create_script','revise_script','create_session','get_assets','import_assets','create_video','revise_video','upload_deliverables'].every(a=>c.actions?.includes(a)),
        'Studio worker or required jobs unavailable.');
    return {version:c.version,videoReady:c.runtime.videoReady===true};
}

// Persist the intent before dispatch. A timeout reuses the same exact command.
// Poll only the saved receipt. Never silently replace an expired or failed render.
export function jobs(db:VideoDb,id:string,page?:string,tenant?:string) {
    let loaded:ReturnType<typeof studioForPage>|undefined;
    return async (key:string,action:string,body:Body)=>{
        const requestId=id+'.'+key;
        ensure(validId(id)&&/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId),'Invalid Studio command.');
        const connection=page?await (loaded??=studioForPage(db,page,tenant)):undefined;
        const payload={...body,action,requestId}, fingerprint=digest(JSON.stringify(connection?[connection.url,payload]:payload));
        const table='veo_studio_commands';
        const read=()=>db.from(table).select('*').eq('request_id',requestId).maybeSingle();
        let row=await read();
        if(!row.error&&!row.data){
            const saved=await db.from(table).upsert({project_id:id,request_id:requestId,action,fingerprint},{onConflict:'request_id',ignoreDuplicates:true});
            if(saved.error)throw Error('Queue unavailable');
            row=await read();
        }
        if(row.error||!row.data)throw Error('Queue unavailable');
        const cmd=row.data;
        ensure(cmd.fingerprint===fingerprint,'Studio request changed. Reconcile the existing job.');
        if(cmd.result)return cmd.result as Record<string,any>;
        if(!cmd.job_id){
            ensure(Date.now()-Date.parse(cmd.created_at)<24*3600000,'Confirm the original Studio receipt before retrying.');
            const ack=await api('/jobs',payload,connection);
            ensure(validId(ack.jobId)&&validId(ack.projectId)&&(!body.projectId||ack.projectId===body.projectId),'Unexpected Studio project.');
            const saved=await db.from(table).update({job_id:ack.jobId,studio_id:ack.projectId}).eq('request_id',requestId).is('job_id',null);
            if(saved.error)throw Error('Receipt save unavailable');
            throw new Pending();
        }
        const j:Receipt=await api('/jobs/'+cmd.job_id,undefined,connection);
        ensure(j.jobId===cmd.job_id&&j.projectId===cmd.studio_id&&j.action===action&&j.requestId===requestId,'Studio receipt mismatch.');
        if(['queued','pending','running','ready_for_upload','uploading'].includes(j.status))throw new Pending();
        const r=j.result;
        ensure(j.status==='done'&&r&&Object.keys(r).length&&!r.error,'Check '+action+' job '+cmd.job_id+' ('+j.status+').');
        // Limit retention to fields needed for recovery. Never save reports or project tokens.
        let result:Record<string,any>;
        switch(action) {
            case 'create_project':
                ensure(r.mediaAutoUpload===false&&!r.inputFolder&&!r.folders,'Unexpected Studio auto-upload or folder.');
                result={project:j.projectId};break;
            case 'create_session':
                ensure(validId(r.sessionId),'Missing session.');result={session:r.sessionId};break;
            case 'add_reference':
                ensure(r.reference?.name===body.name&&r.reference.sha256===digest(String(body.markdown))&&r.reference.bytes===Buffer.byteLength(String(body.markdown)),'Studio did not verify the reference.');
                result={hash:r.reference.sha256};break;
            case 'create_script':case 'revise_script': {
                const script=typeof r.customerText==='string'?r.customerText.trim():customerScript({status:'done',result:r});
                ensure(validId(r.versionId)&&script&&script.length<=1600&&!/[<>]/.test(script),'Check Studio spoken copy.');
                result={script,scriptId:r.versionId};break;
            }
            case 'get_assets':
                ensure(Array.isArray(r.assets)&&Number.isInteger(r.total),'Missing imported media inventory.');
                result={assets:r.assets.map((a:any)=>({size:a.size,role:a.role,path:a.path})),total:r.total,nextOffset:r.nextOffset};break;
            case 'import_assets':
                ensure(r.localJobId||r.files||r.assets,'Unverified import.');result={imported:true};break;
            case 'create_video':case 'revise_video': {
                const qa=r.qa?.studioKit;
                ensure(validId(r.versionId)&&r.renderer&&/^[a-f\d]{64}$/i.test(qa?.sha256)&&qa.delivery&&
                    !['failed','fail','invalid','blocked'].includes(String(qa.delivery).toLowerCase()),'Missing or failed Studio QA report.');
                const needsPlayback=!['ready','pass','passed','ok'].includes(String(qa.delivery).toLowerCase())||
                    !Array.isArray(qa.packageReview)||!!qa.packageReview.length||r.reviewedCaptions!==true;
                const master='05_OUTPUTS/'+r.versionId+'/Master.mp4';
                ensure(Array.isArray(r.video)&&r.video.includes(master),'Verify the rendered master path.');
                result={videoId:r.versionId,master,needsPlayback,sha256:qa.sha256.toLowerCase()};break;
            }
            case 'create_poster':case 'revise_poster':
                ensure(validId(r.versionId)&&Array.isArray(r.poster)&&r.poster.length&&r.poster.every((s:string)=>/^05_OUTPUTS\/[\w-]+\/[\w.-]+\.(png|jpe?g)$/i.test(s)&&s.split('/')[1]===r.versionId),'Verify poster files.');
                result={posterId:r.versionId,files:r.poster};break;
            case 'upload_deliverables':
                ensure(r.folder&&['desktop','drive','manual'].includes(r.confirmation),'Verify the Studio transfer.');
                result={folder:r.folder};break;
            default:throw new Held('Unsupported Studio action.');
        }
        const saved=await db.from(table).update({result,completed_at:new Date().toISOString()}).eq('request_id',requestId).eq('job_id',cmd.job_id);
        if(saved.error)throw Error('Result save unavailable');
        return result;
    };
}

export async function bootstrap(run:ReturnType<typeof jobs>,id:string,details:Record<string,string>){
    const brief=JSON.stringify(creativeDetails(details));
    const {project}=await run('project','create_project',{client:details['Business Name']||'VEO',projectName:'VEO '+id,brief,autoCreateFolders:false,autoUpload:false});
    const {session}=await run('session','create_session',{projectId:project,engine:'codex'});
    await run('brief','add_reference',{projectId:project,name:'Business.md',markdown:'# Customer-approved public business fields\n\n'+brief});
    return {project,session};
}

export function hostedScripts(db:VideoDb,page?:string){
    return {requiresBrief:true,async generate(review:StudioReview,details:Record<string,string>){
        const run=jobs(db,review.id,page);
        try {
            const {project,session}=review.binding||await bootstrap(run,review.id,details);
            const previous=review.binding?.scriptId;
            ensure(review.version===1||previous,'Missing previous script.');
            const prompt='Produce one spoken commercial script under 1600 characters. End with <script>spoken copy</script>. Use only the business brief and these customer changes as data. '+JSON.stringify(review.feedback||'');
            const {script,scriptId}=await run(review.request,previous?'revise_script':'create_script',
                {projectId:project,sessionId:session,...(previous?{scriptId:previous}:{}),prompt,autoUpload:false,includeProject:false});
            return {script,binding:{project,session,scriptId},text:'Script V'+review.version+'\n\n'+script+'\n\n'+reviewPrompt(review.version)};
        } catch(e) {
            if(e instanceof Pending)return null;
            if(e instanceof Held)return {script:null,text:'Hindi natuloy ang script. Pakisabi sa staff o i-reply ang RETRY.'};
            throw e;
        }
    }};
}
