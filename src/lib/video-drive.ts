import {readFile} from 'node:fs/promises';
import {digest,ensure,Held} from './hosted-studio';
import type {Project} from './video-project';

const folder='application/vnd.google-apps.folder';
type Permission={id:string;type:string;role:string;emailAddress?:string};
export type Item={id:string;name:string;mimeType:string;parents:string[];size?:string;sha256Checksum?:string;version:string;permissions?:Permission[];ownedByMe:boolean;trashed:boolean;appProperties?:Record<string,string>};
const fields='id,name,mimeType,parents,size,sha256Checksum,version,permissions(id,type,role,emailAddress),ownedByMe,trashed,appProperties';
const isId=(id:string)=>/^[\w-]{5,180}$/.test(id);
export const folderUrl=(id:string)=>'https://drive.google.com/drive/folders/'+id;
export const fileUrl=(id:string)=>'https://drive.google.com/file/d/'+id+'/view';
function account(kind:'staff'|'viewers',id:string) {
    const email=JSON.parse(process.env.VEO_VIDEO_DRIVE_ACCOUNTS||'{}')[kind]?.[id]?.trim().toLowerCase();
    ensure(typeof email==='string'&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),'Configure verified '+kind+' Google account.');
    return email as string;
}
export function restricted(item:Item,email?:string,role?:'reader'|'writer'){
    ensure(item.ownedByMe&&!item.trashed&&item.permissions?.some(p=>p.type==='user'&&p.role==='owner')&&
        item.permissions.every(p=>p.type==='user'&&(p.role==='owner'||(email&&p.emailAddress?.toLowerCase()===email&&p.role===role))),
        'Drive access is unverified or too broad. Resolve permissions first.');
    return item;
}
export function inventory(items:Item[],poster=false) {
    const counts:Record<string,number>={};
    let bytes=0;
    const files=items.map(f=>{
        const ext=f.name.split('.').pop()?.toLowerCase()||'';
        const role=/^(mp4|mov|webm|m4v|mkv|avi)$/.test(ext)?'video':/^(png|jpeg|jpg|webp|heic)$/.test(ext)?'image':/^(mp3|wav|aac|m4a|flac)$/.test(ext)?'audio':'';
        ensure(role&&f.mimeType.startsWith(role+'/')&&Number(f.size)>0&&f.sha256Checksum&&/^[a-f0-9]{64}$/i.test(f.sha256Checksum)&&
            !/[/\\\x00-\x1f]/.test(f.name),'Remove unsupported, empty or unverifiable media.');
        counts[role]=(counts[role]||0)+1;bytes+=Number(f.size);
        return [f.id,f.name,f.version,f.size,f.sha256Checksum];
    }).sort((a,b)=>String(a[0]).localeCompare(String(b[0])));
    ensure(new Set(items.map(i=>i.name.toLowerCase())).size===items.length,'Give each uploaded file a unique name.');
    ensure(counts.video>0&&counts.video<=12&&bytes<=4294967296&&files.length<=100,'Upload 1–12 video clips, at most 100 files and 4 GiB.');
    if(poster)ensure(items.some(f=>/^logo\.(jpg|jpeg|png|webp)$/i.test(f.name))&&counts.image>=2,'Include Logo.png or Logo.jpg and a separate product photo.');
    return {snapshot:digest(JSON.stringify(files)),counts};
}

// A dedicated My Drive owner account is also signed in on the Studio worker.
// No arbitrary URL is fetched. Never modify existing broad permissions.
export async function videoDrive(p:Project) {
    const root=process.env.VEO_VIDEO_DRIVE_ROOT||'';
    const path=process.env.VEO_VIDEO_DRIVE_TOKEN_FILE;
    ensure(path&&isId(root),'Configure the private Drive root and worker token.');
    const token=(await readFile(path,'utf8')).trim();
    ensure(token,'Renew the Studio Drive credential.');
    async function api(route:string,query:Record<string,string>,body?:object,method=body?'POST':'GET') {
        const response=await fetch('https://www.googleapis.com/drive/v3/files'+route+'?'+new URLSearchParams(query),{
            headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},redirect:'error',
            body:body?JSON.stringify(body):undefined,method,signal:AbortSignal.timeout(20000),cache:'no-store'});
        if(response.status===429||response.status>=500)throw Error('Drive temporarily unavailable');
        ensure(response.ok,'Check the private Drive account and permissions (HTTP '+response.status+').');
        return response.status===204?null:response.json();
    }
    async function get(id:string):Promise<Item>{
        ensure(isId(id),'Invalid Drive identifier.');
        return api('/'+id,{fields});
    }
    async function list(parent:string,filter=''):Promise<Item[]>{
        ensure(isId(parent),'Invalid Drive folder.');
        const data=await api('',{q:"'"+parent+"' in parents and trashed=false"+filter,pageSize:'500',
            fields:'incompleteSearch,nextPageToken,files('+fields+')'});
        ensure(!data.incompleteSearch&&!data.nextPageToken&&Array.isArray(data.files),'Check incomplete Drive listing.');
        return data.files;
    }
    const rootItem=restricted(await get(root));
    ensure(rootItem.mimeType===folder,'Choose a restricted My Drive folder.');
    const own=(id:string,email?:string,role?:'writer'|'reader')=>get(id).then(f=>restricted(f,email,role));
    const staff=()=>account('staff',p.staff_id!);
    const viewer=()=>account('viewers',p.contact_id);
    async function create(parent:string,name:string,tag:string,source?:Item,email?:string,role?:'writer'|'reader'){
        const key=digest(tag);
        const matches=await list(parent," and appProperties has { key='veo' and value='"+key+"' }");
        ensure(matches.length<=1,'Resolve duplicate Drive bindings.');
        if(!matches.length){
            const same=await list(parent," and name='"+name.replace(/\\/g,'\\\\').replace(/'/g,"\\'")+"'");
            ensure(!same.length,'Reconcile existing Drive names before creating folders.');
        }
        const item:Item=matches[0]||await api(source?'/'+source.id+'/copy':'',{fields},{name,parents:[parent],appProperties:{veo:key},...(!source?{mimeType:folder}:{})});
        const result=await own(item.id,email,role);
        ensure(result.parents?.length===1&&result.parents[0]===parent&&result.appProperties?.veo===key&&
            (source?result.sha256Checksum&&result.sha256Checksum===source.sha256Checksum:result.mimeType===folder),'Check Drive file identity.');
        return result;
    }
    async function grant(id:string,email:string,role:'writer'|'reader'){
        const check=async()=> (await own(id,email,role)).permissions?.find(a=>a.role===role&&a.emailAddress?.toLowerCase()===email);
        if(!await check())await api('/'+id+'/permissions',{sendNotificationEmail:'false',fields:'id'},{type:'user',emailAddress:email,role});
        const saved=await check();
        ensure(saved?.id,'Verify the Drive grant.');
        return saved.id;
    }
    async function prepare(name:string,facebookId:string){
        ensure(/^\d+$/.test(facebookId),'Check Facebook Page ID.');
        const page=await create(root,name.trim().replace(/[\\\/]/g,'-')+' ['+facebookId+']','page:'+p.page_id);
        const client=await create(page.id,'C-'+p.contact_id,'client:'+p.contact_id);
        const project=await create(client.id,'P-'+p.id,p.id);
        const input=await create(project.id,'input',p.id+'.input',undefined,staff(),'writer');
        const staging=await create(project.id,'staging',p.id+'.staging');
        const grantId=await grant(input.id,staff(),'writer');
        return {inputId:input.id,grantId,stagingId:staging.id,resourceUrl:folderUrl(input.id)};
    }
    async function inspect(){
        const id=p.state.inputId!;
        const input=await own(id,staff(),'writer');
        ensure(input.appProperties?.veo===digest(p.id+'.input')&&input.permissions?.some(a=>a.id===p.state.grantId&&a.role==='writer'),'Staff upload access changed.');
        const files=await list(id);
        return {...inventory(files,p.state.package==='poster'),files};
    }
    async function staging(){
        const stage=await own(p.state.stagingId!);
        ensure(stage.appProperties?.veo===digest(p.id+'.staging'),'Wrong staging folder.');
        return stage.id;
    }
    async function freeze(){
        const {files,snapshot}=await inspect();
        ensure(snapshot===p.state.snapshot,'Input changed. Recheck uploads.');
        const locked=await create(await staging(),'Source-'+snapshot.slice(0,12),p.id+'.source.'+snapshot);
        for(const src of files)await create(locked.id,src.name,snapshot+'.'+src.id,src);
        const copies=await list(locked.id);
        ensure(copies.length===files.length&&files.every(f=>copies.some(c=>c.sha256Checksum===f.sha256Checksum&&c.name===f.name)),'Check private source copies.');
        return {url:folderUrl(locked.id),sizes:copies.map(c=>Number(c.size)).sort((a,b)=>a-b)};
    }
    async function transfer(label:string){
        const dest=await create(await staging(),label,p.id+'.'+label);
        return folderUrl(dest.id);
    }
    async function outputs(url:string,destination:string,sha?:string){
        const id=/^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([\w-]+)(?:\?.*)?$/.exec(url)?.[1];
        ensure(id,'Studio must confirm a Drive folder.');
        const dest=destination.split('/').at(-1)!;
        const delivered=await own(id);
        ensure(id===dest||delivered.parents?.[0]===dest,'Studio returned a different upload destination.');
        const files=(await list(id)).map(x=>restricted(x));
        if(sha)ensure(files.length===1&&files[0].mimeType==='video/mp4'&&files[0].sha256Checksum===sha,'Verify the delivered MP4 and checksum.');
        else ensure(files.length>0&&files.every(f=>/^image\/(png|jpeg)$/.test(f.mimeType)&&f.sha256Checksum),'Review poster delivery.');
        return files;
    }
    async function playback(item:Item){
        const email=staff();
        const copy=await create(await staging(),'Staff-V'+p.state.version+'.mp4',p.id+'.playback.'+p.state.videoId,item,email,'reader');
        await grant(copy.id,email,'reader');
        return copy.id;
    }
    async function preview(item:Item){
        const email=viewer();
        const copy=await create(await staging(),'Preview-V'+p.state.version+'.mp4',p.id+'.preview.'+p.state.videoId,item,email,'reader');
        await grant(copy.id,email,'reader');
        return {previewId:copy.id,output:fileUrl(copy.id)};
    }
    function manifest(files:Item[]){
        return digest(JSON.stringify(files.map(f=>[f.id,f.name,f.mimeType,f.sha256Checksum,f.appProperties?.veo]).sort()));
    }
    async function release(items:Item[]){
        items=[items[0],...items.slice(1).sort((a,b)=>a.id.localeCompare(b.id))];
        const email=viewer(),tag=p.id+'.release.'+p.state.decision!.id;
        const output=await create(await staging(),'Output-V'+p.state.version,tag,undefined,email,'reader');
        const previouslyShared=output.permissions?.some(a=>a.role==='reader');
        if(!previouslyShared)for(const [index,item] of items.entries())await create(output.id,index?'Poster-'+index+'.'+item.name.split('.').at(-1):'Master.mp4',tag+'.'+index,item);
        const actual=await list(output.id);
        ensure(actual.length===items.length&&items.every((item,i)=>actual.some(a=>restricted(a,email,'reader').appProperties?.veo===digest(tag+'.'+i)&&a.sha256Checksum===item.sha256Checksum)),'Check final file list and hashes.');
        await grant(output.id,email,'reader');
        return {manifest:manifest(actual),outputId:output.id,finalUrl:folderUrl(output.id)};
    }
    async function verify(id:string,tag:string){
        const email=viewer(),item=await own(id,email,'reader');
        ensure(item.appProperties?.veo===digest(p.id+tag)&&item.permissions?.some(p=>p.role==='reader'),'Viewer grant changed.');
        ensure(item.parents?.[0]===await staging(),'Delivery location changed.');
        if(tag.startsWith('.preview.')){
            ensure(item.mimeType==='video/mp4'&&item.sha256Checksum===p.state.sha256,'Preview changed since approval.');
        }else{
            ensure(item.mimeType===folder&&p.state.manifest&&manifest((await list(id)).map(f=>restricted(f,email,'reader')))===p.state.manifest,
                'Final package changed. Reconcile the files before delivery.');
        }
    }
    async function revokeInput(){
        const {inputId,grantId}=p.state;
        if(!inputId||!grantId)return;
        const input=await get(inputId);
        if(input.appProperties?.veo!==digest(p.id+'.input')||!isId(grantId))throw new Held('Verify staff access.');
        if(input.permissions?.some(a=>a.id===grantId&&a.role==='writer'))await api('/'+inputId+'/permissions/'+grantId,{},undefined,'DELETE');
        await own(inputId);
    }
    return {prepare,inspect,playback,freeze,transfer,outputs,preview,release,verify,revokeInput};
}
