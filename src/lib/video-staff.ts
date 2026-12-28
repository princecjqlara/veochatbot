import {randomUUID} from 'node:crypto';
import type {Project} from './video-project';

export function staffChange(p:Project,actor:string,body:Record<string,unknown>):Partial<Project>|null {
    const s=p.state;
    if(!s.hosted||p.sending_at||!actor||actor!==p.staff_id)return null;
    const phase=p.phase;
    if(body.action==='edit_script'&&['staff','uploads'].includes(phase)&&!s.reviewId) {
        const text=typeof body.script==='string'?body.script.trim():'';
        if(!text||text.length>1600||/[<>]/.test(text)||text===p.script)return null;
        return {script:text,script_version:p.script_version+1,phase:'copy_send',request_id:randomUUID(),
            state:{...s,staffText:true,approvalId:'',snapshot:undefined,checkedAt:undefined,counts:undefined}};
    }
    if(body.action==='prepare'&&phase==='staff'&&s.approvalId&&!s.reviewId)
        return {phase:'prepare',state:{...s,package:body.package==='poster'?'poster':'video'}};
    if(body.action==='inspect'&&phase==='uploads'&&s.approvalId&&!s.reviewId){
        const notes=String(body.notes||'').trim();
        if(notes.length>1500)return null;
        return {phase:'inspect',state:{...s,notes,package:body.package==='poster'?'poster':'video',
            snapshot:undefined,counts:undefined,checkedAt:undefined}};
    }
    if(body.action==='playback'&&phase==='playback'&&s.playbackId&&s.videoId&&s.needsPlayback&&body.confirmed===true)
        return {phase:'publish',state:{...s,qaBy:actor,qaAt:new Date().toISOString()}};
    if(body.action==='hold'&&phase==='final')return {state:{...s,held:!s.held}};
    if(body.action==='authorize'&&phase==='final'&&s.acceptedAt&&s.acceptanceId&&s.videoId&&s.previewId&&
       !s.held&&!s.decision&&p.order_id&&(body.mode==='only'||body.mode==='paid')){
        return {phase:body.mode==='paid'?'settlement':'unlock',state:{...s,decision:{id:randomUUID(),mode:body.mode,
            approval:s.acceptanceId,videoId:s.videoId,actor,at:new Date().toISOString()}}};
    }
    if(body.action==='cancel_decision'&&phase==='settlement')return {phase:'final',state:{...s,decision:undefined}};
    if(body.action==='reinspect'&&phase==='failed'&&s.retryPhase==='submit'&&s.reviewId&&!s.frozen&&body.confirmed===true)
        return {phase:'inspect',state:{...s,snapshot:undefined,counts:undefined,checkedAt:undefined,retryPhase:undefined}};
    if(body.action==='retry'&&phase==='failed'&&s.retryPhase){
        return {phase:s.retryPhase,state:{...s,retryPhase:undefined}};
    }
    if(body.action==='rerender'&&phase==='failed'&&s.retryPhase==='rendering'&&body.confirmed===true)
        return {phase:'rendering',state:{...s,retryPhase:undefined,attempt:(s.attempt||0)+1}};
    return null;
}
