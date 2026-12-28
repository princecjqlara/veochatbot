'use client';
import {useEffect,useState} from 'react';
import {startAdaptivePolling} from '@/lib/adaptive-polling';
import type {Project} from '@/lib/video-project';
export type VideoChoice={key:string;project?:string;revision?:number;separate?:boolean;ready:boolean};
const button='rounded-md border border-indigo-300 bg-white px-3 py-2 font-semibold text-indigo-800 disabled:opacity-50';
const field='mt-1 w-full rounded-md border bg-white p-2';

export default function VeoVideoDraft({contact,page,seller,onChoice,choiceKey}:{
    contact:string;page:string;seller:string;choiceKey:string;onChoice:(v:VideoChoice)=>void
}){
    const [project,setProject]=useState<Project|null>(),[separate,setSeparate]=useState(false);
    const [error,setError]=useState(''),[busy,setBusy]=useState(false),[tick,setTick]=useState(0);
    const [script,setScript]=useState(''),[editing,setEditing]=useState(false);
    const [notes,setNotes]=useState<string>(),[extra,setExtra]=useState<boolean>();
    useEffect(()=>{
        if(separate){setProject(undefined);return;}
        async function refresh(signal:AbortSignal){
            try{
                const r=await fetch('/api/workspace/video?contact_id='+encodeURIComponent(contact),{signal,cache:'no-store'});
                const data=await r.json();
                if(!r.ok)throw Error(data.error);
                if(!signal.aborted){
                    const p=data.projects.find((v:Project)=>v.contact_id===contact&&v.page_id===page&&v.staff_id===seller&&v.state.hosted);
                    setProject(p||null);setError('');
                }
            }catch(e){if(!signal.aborted)setError(e instanceof Error?e.message:'Video draft unavailable.');throw e;}
        }
        return startAdaptivePolling(refresh,{intervalMs:15000,immediate:true});
    },[contact,page,seller,tick,separate]);
    const s=project?.state;
    const ready=!!(s?.approvalId&&s.snapshot&&s.checkedAt&&Date.now()-Date.parse(s.checkedAt)<900000&&
        project?.phase==='uploads'&&!s.reviewId&&!editing&&!busy&&!error&&
        (notes===undefined||notes===(s.notes||''))&&(extra===undefined||extra===(s.package==='poster')));
    useEffect(()=>{
        onChoice({key:choiceKey,ready:separate||ready,separate,project:separate?undefined:project?.id,revision:separate?undefined:project?.revision});
    },[choiceKey,separate,ready,project?.id,project?.revision,onChoice]);
    async function act(action:string){
        setBusy(true);setError('');
        try{
            const r=await fetch('/api/workspace/video',{method:'POST',headers:{'Content-Type':'application/json'},
                body:JSON.stringify({action,page_id:page,contact_id:contact,id:project?.id,revision:project?.revision,
                    script,notes:notes??s?.notes,package:(extra??(s?.package==='poster'))?'poster':'video'})});
            const result=await r.json();
            if(!r.ok)throw Error(result.error);
            setEditing(false);setProject(undefined);setTick(n=>n+1);
        }catch(e){setError(e instanceof Error?e.message:'Check the draft.');}
        finally{setBusy(false);}
    }
    return <section className="space-y-3 rounded-lg border border-indigo-200 bg-indigo-50 p-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-3"><strong>Video production</strong>
            <label><input type="checkbox" checked={separate} onChange={e=>setSeparate(e.target.checked)}/> Separate sale without video production</label></div>
        {!separate&&<>
            {error&&<p role="alert" className="text-red-800">{error}</p>}
            {project===undefined?<p>Checking this assignment…</p>:<>
                {project&&<><p>Script V{project.script_version} · {s?.approvalId?'Client approved':'Waiting for approval'} · {project.phase.replaceAll('_',' ')}</p>
                <p className="whitespace-pre-wrap rounded-md bg-white p-3">{project.script}</p>
                {project.issue&&<p className="text-amber-900">{project.issue}</p>}</>}
                {!project||['staff','uploads'].includes(project.phase)?<>
                    {!editing?<button type="button" className={button} onClick={()=>{setEditing(true);setScript(project?.script||'');}}>{project?'Edit script':'Add missing script'}</button>:
                    <div className="space-y-2"><textarea aria-label="Customer script" className={field} maxLength={1600} rows={6} value={script} onChange={e=>setScript(e.target.value)}/>
                        <button type="button" className={button} disabled={busy||!script.trim()||script.trim()===project?.script}
                            onClick={()=>void act(project?'edit_script':'manual_script')}>Send for client approval</button>
                        <button className="ml-3" type="button" onClick={()=>setEditing(false)}>Cancel edit</button></div>}
                    {project&&!editing&&<div className="space-y-3">
                        <label className="block"><input type="checkbox" checked={extra??(s?.package==='poster')} onChange={e=>setExtra(e.target.checked)}/> Include a promotional poster</label>
                        {project.phase==='staff'?<button type="button" className={button} disabled={busy} onClick={()=>void act('prepare')}>Prepare private upload folder</button>:<>
                            <a href={s?.resourceUrl} target="_blank" rel="noreferrer" className="font-semibold text-indigo-800 underline">Open input folder</a>
                            <p>Upload 1–12 clips directly into the folder. For a poster, include a logo named Logo.png and a separate product photo.</p>
                            <label className="block">Production notes<textarea className={field} rows={3} maxLength={1500} value={notes??s?.notes??''} onChange={e=>setNotes(e.target.value)}/></label>
                            <button type="button" className={button} disabled={busy} onClick={()=>void act('inspect')}>Check uploads and save notes</button>
                            {ready&&<p className="font-medium text-emerald-800">Ready to submit · {Object.entries(s?.counts||{}).map(([k,n])=>n+' '+k).join(' · ')}</p>}
                        </>}
                    </div>}
                </>:<a href="/dashboard/video" className="text-indigo-800 underline">Track this project in Video orders</a>}
            </>}
        </>}
    </section>;
}
