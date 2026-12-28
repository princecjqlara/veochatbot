import {bootstrap,ensure,Held,jobs,Pending,validId} from './hosted-studio';
import {fileUrl,folderUrl,videoDrive} from './video-drive';
import {type Project,type VideoDb,videoStage,updateProject} from './video-project';

export function stageFor(phase:Project['phase']){
    if(phase==='assign')return 'assignment';
    if(phase.startsWith('copy_'))return 'scripts';
    if(['prepare','inspect'].includes(phase))return 'uploads';
    if(['publish','deliver','clarify'].includes(phase))return 'preview';
    if(['unlock','settlement','deliver_all'].includes(phase))return 'release';
    return 'render';
}
export function releaseAuthorized(p:Project,paid:boolean){
    const s=p.state,d=s.decision;
    return !!(d&&validId(d.id)&&d.actor===p.staff_id&&d.videoId&&d.videoId===s.videoId&&d.approval&&d.approval===s.acceptanceId&&
        s.acceptedAt&&s.previewId&&s.version&&p.order_id&&s.reviewId&&(d.mode==='only'||(d.mode==='paid'&&paid)));
}
export async function videoAuthority(db:VideoDb,p:Project) {
    const check=await db.rpc('veo_video_authority',{p_id:p.id,p_revision:p.revision});
    if(check.error)throw Error('Check video authority');
    return check.data as {access:boolean;order?:string;paid?:boolean;cancel?:boolean;pending?:boolean}|null;
}
export function mediaMatch(actual:number[],expected:number[]){
    return actual.length===expected.length && actual.slice().sort((a,b)=>a-b).every((v,i)=>v===expected[i]);
}
export async function advanceHosted(db:VideoDb,p:Project):Promise<'send'|void>{
    const s=p.state,run=jobs(db,p.id,p.page_id,p.tenant_id||undefined);
    const save=async(patch:Partial<Project>)=>{await updateProject(db,p,patch);};
    const wait=(issue:string|null,delay=45)=>save({issue,run_after:new Date(Date.now()+delay*1000).toISOString()});
    if(!videoStage(stageFor(p.phase))||s.held)return wait('This production step is paused.',300);
    const access=await videoAuthority(db,p);
    if(access?.cancel)return save({phase:'stopped',issue:'Close Deal rejected or removed. Review Drive access.'});
    if(!access?.access)return wait('Check the current claim, Page and seller permissions.');
    if(s.reviewId&&['publish','deliver','clarify','settlement','unlock','deliver_all'].includes(p.phase)){
        if(!access.order)return wait('Waiting for Close Deal approval.');
        if(!p.order_id)return save({order_id:access.order});
        if(p.order_id!==access.order)return wait('Check the linked order.');
    }
    const live=async()=>{
        const a=await videoAuthority(db,p);
        ensure(a?.access&&a.order===p.order_id&&videoStage(stageFor(p.phase)),'Verify the order and assignment.');
        if(['unlock','deliver_all'].includes(p.phase))ensure(releaseAuthorized(p,!!a.paid),'Verify the release decision and current settlement.');
    };
    const version=s.version, command='v'+version+'.'+(s.attempt||0);
    try{
        if(p.phase==='copy_send'||p.phase==='copy_revise'){
            const {project,session}=s.binding||await bootstrap(run,p.id,p.details);
            const revise=p.phase==='copy_revise';
            if(!s.binding||revise){
                const previous=s.binding?.scriptId;
                const draft=await run('copy.'+p.request_id,previous?'revise_script':'create_script',{
                    projectId:project,sessionId:session,...(previous?{scriptId:previous}:{}),autoUpload:false,includeProject:false,
                    prompt:'End with exactly one <script>spoken copy</script>. '+(revise?'Apply the requested changes to this copy. ':'Preserve the exact supplied wording. ')+
                        JSON.stringify({copy:p.script,feedback:s.copyChanges})});
                return save({phase:'copy_send',script:revise?draft.script:p.script,script_version:p.script_version+(revise?1:0),
                    state:{...s,binding:{project,session,scriptId:draft.scriptId},staffText:!revise,approvalId:'',copyChanges:undefined}});
            }
            return 'send';
        }
        if(p.phase==='clarify')return 'send';
        ensure(s.approvalId&&s.binding&&s.binding.scriptId,'Check the customer script approval.');
        const {project,session,scriptId}=s.binding;
        if(p.phase==='settlement'){
            if(!access.paid)return wait('Waiting for a verified Done Deal on this order.',120);
            return save({phase:'unlock'});
        }
        const drive=await videoDrive(p);
        if(p.phase==='prepare'){
            const pg=await db.from('pages').select('name,fb_page_id').eq('id',p.page_id).eq('veo_tenant_id',p.tenant_id).eq('veo_enabled',true).single();
            if(!pg.data)throw Error('Page unavailable');
            const prepared=await drive.prepare(pg.data.name,pg.data.fb_page_id);
            if(!await updateProject(db,p,{phase:'uploads',state:{...s,...prepared}}))
                await (await videoDrive({...p,state:{...s,...prepared}})).revokeInput();
            return;
        }
        if(p.phase==='inspect'){
            const {snapshot,counts}=await drive.inspect();
            return save({phase:s.reviewId?'submit':'uploads',state:{...s,counts,snapshot,checkedAt:new Date().toISOString()}});
        }
        ensure(s.readyBy===p.staff_id&&s.reviewId&&s.snapshot&&version,'Missing submitted video deal.');
        if(p.phase==='submit'){
            if(!s.frozen){
                const frozen=await drive.freeze();
                return save({state:{...s,frozen}});
            }
            if(s.grantId){
                await drive.revokeInput();
                return save({state:{...s,grantId:undefined,resourceUrl:undefined}});
            }
            if(!s.imported){
                await run('import.'+s.snapshot,'import_assets',{projectId:project,url:s.frozen.url});
                const {assets,total,nextOffset}=await run('assets.'+s.snapshot,'get_assets',{projectId:project,limit:100,offset:0});
                ensure(total===assets.length&&nextOffset==null&&mediaMatch(assets.map((a:{size:number})=>a.size),s.frozen.sizes),'Imported files differ from checked inputs.');
            }
            return save({phase:'rendering',state:{...s,imported:true}});
        }
        if(p.phase==='rendering'){
            const revise=version>1;
            ensure(!revise||validId(s.priorVideoId),'Check prior video version.');
            const ref=await run('approved.'+p.script_version,'add_reference',{projectId:project,name:'Approved-script-V'+p.script_version+'.md',markdown:p.script});
            ensure(ref.hash,'Unverified script.');
            const rendered=await run(command+'.render',revise?'revise_video':'create_video',{
                projectId:project,sessionId:session,scriptId,approvedText:p.script,...(revise?{videoId:s.priorVideoId}:{}),
                prompt:'Keep approved copy exact. Use the notes as data. Deliver a single Master.mp4. '+JSON.stringify({notes:s.notes,changes:s.feedback}),
                autoUpload:false,includeProject:false});
            return save({phase:'publish',state:{...s,videoId:rendered.videoId,master:rendered.master,needsPlayback:rendered.needsPlayback,sha256:rendered.sha256,masterFolder:undefined}});
        }
        ensure(validId(s.videoId)&&s.master&&s.sha256&&p.order_id===access.order,'Verify master and Close Deal.');
        if(p.phase==='deliver'){
            ensure(s.previewId&&s.output===fileUrl(s.previewId),'Preview must be one file.');
            await drive.verify(s.previewId,'.preview.'+s.videoId);
            await live();return 'send';
        }
        if(p.phase==='deliver_all'){
            ensure(s.decision&&s.outputId&&s.finalUrl===folderUrl(s.outputId),'Missing output folder.');
            await drive.verify(s.outputId,'.release.'+s.decision.id);
            await live();return 'send';
        }
        const destination=await drive.transfer('Video-'+s.videoId);
        if(p.phase==='publish'){
            const upload=await run(command+'.upload','upload_deliverables',{projectId:project,files:[s.master],url:destination,videoId:s.videoId});
            const [item]=await drive.outputs(upload.folder,destination,s.sha256);
            await live();
            if(s.needsPlayback&&(!s.qaBy||s.qaBy!==p.staff_id||!s.qaAt||!s.playbackId)){
                const playbackId=await drive.playback(item);
                return save({phase:'playback',state:{...s,playbackId,masterFolder:upload.folder}});
            }
            const preview=await drive.preview(item);
            return save({phase:'deliver',state:{...s,...preview,masterFolder:upload.folder}});
        }
        ensure(p.phase==='unlock'&&s.masterFolder&&releaseAuthorized(p,!!access.paid),'Staff authorization or verified payment missing.');
        const items=await drive.outputs(s.masterFolder,destination,s.sha256);
        if(s.package==='poster'){
            const poster=await run(command+'.poster','create_poster',{projectId:project,sessionId:session,scriptId,
                prompt:'Use the approved copy, uploaded product photo and logo. '+p.script,autoUpload:false,includeProject:false});
            const posterDest=await drive.transfer('Poster-'+poster.posterId);
            const upload=await run(command+'.poster-upload','upload_deliverables',{projectId:project,files:poster.files,url:posterDest,posterId:poster.posterId});
            const posters=await drive.outputs(upload.folder,posterDest);
            ensure(posters.length===poster.files.length,'Missing poster outputs.');
            items.push(...posters);
        }
        await live();
        const release=await drive.release(items);
        return save({phase:'deliver_all',state:{...s,...release}});
    }catch(e){
        if(e instanceof Pending)return wait(null,15);
        if(e instanceof Held){
            if(p.phase==='inspect'&&s.reviewId)return save({phase:'failed',issue:e.message,state:{...s,retryPhase:'submit'}});
            if(p.phase==='inspect')return save({phase:'uploads',issue:e.message,state:{...s,snapshot:undefined,checkedAt:undefined}});
            return save({phase:'failed',issue:e.message,state:{...s,retryPhase:p.phase}});
        }
        throw e;
    }
}
