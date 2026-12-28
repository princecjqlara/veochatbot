'use client';

import { useCallback, useEffect, useState } from 'react';
import { startAdaptivePolling } from '@/lib/adaptive-polling';
import Link from 'next/link';
import { ArrowUpRight, Check, Film, RefreshCw, Settings2 } from 'lucide-react';
import type { Project, VideoSettings, Phase } from '@/lib/video-project';

type Job = Project & { events?:{phase:string;version?:number;created_at:string;reminder:boolean;message_id?:number}[]; customer?:string; staff?:string; orders:{id:string;description:string;currency:string;total_minor:number;paid_minor:number}[] };
type Board = { serviceOrders:boolean; count:number; owner:boolean; pages:{id:string;name:string;settings?:VideoSettings}[]; projects:Job[] };
const labels:Record<Phase,string>={
    playback:'Verify video before preview',copy_send:'Sending script for review',copy_review:'Waiting for script approval',copy_revise:'Revising script',inspect:'Checking raw files',
    publish:'Verifying preview',settlement:'Waiting for verified Done Deal',unlock:'Preparing authorized package',deliver_all:'Sending final folder',
    assign:'Finding available staff',staff:'Check script and arrange order',deposit:'Sending deposit request',
    prepare:'Waiting for Studio resource link',uploads:'Staff upload needed',
    submit:'Sending to Studio',rendering:'Rendering video',
    failed:'Studio needs attention',deliver:'Sending preview',review:'Waiting for video approval',clarify:'Confirming changes',
    balance:'Approved · Sending payment summary',final:'Approved · Staff review needed',closed:'Closed',stopped:'Stopped'
};
const button='inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-800 disabled:opacity-50';
const secondary='inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50';
const field='mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-normal text-slate-900';
const money=(amount:number,currency:string)=>currency+' '+(amount/100).toLocaleString('en-PH',{minimumFractionDigits:2});
const endpoint='/api/workspace/video';

export default function VideoPage() {
    const [data,setData]=useState<Board>();
    const [error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
    const [offset,setOffset]=useState(0),[filter,setFilter]=useState('all');
    const reload=useCallback(async (signal?:AbortSignal)=>{
        try {
            const response=await fetch(endpoint+'?offset='+offset,{cache:'no-store',signal});
            const result=await response.json();
            if (!response.ok) throw Error(result.error);
            if (signal?.aborted) return;
            if (result.count<=offset && offset>0) setOffset(Math.max(0,offset-50));
            setData(result);setError('');
        } catch(e) {
            if (!signal?.aborted) setError(e instanceof Error?e.message:'Unable to refresh.');
            if (signal) throw e;
        }
    },[offset]);
    useEffect(()=>startAdaptivePolling(reload,{intervalMs:30000,immediate:true}),[reload]);
    async function save(payload:Record<string,unknown>) {
        setBusy(true);setNotice('');setError('');
        try {
            const response=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
            const result=await response.json();
            if (!response.ok) throw Error(result.error);
            await reload();setNotice(payload.action==='settings'?'Page settings saved.':'Project updated.');
        } catch(e) {setError(e instanceof Error?e.message:'Refresh before retrying.');}
        finally {setBusy(false);}
    }
    const rows=data?.projects.filter(p=>filter==='all'||p.page_id===filter) || [];
    return <div className="mx-auto max-w-5xl space-y-5 text-slate-900">
        <header className="flex items-center justify-between gap-3">
            <div><p className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-indigo-700"><Film size={16}/> Production</p>
                <h1 className="text-2xl font-bold tracking-tight">Video orders</h1>
                <p className="mt-1 text-sm text-slate-600">Review approved scripts, track delivery and finish the payment check.</p></div>
            <button className={secondary} onClick={()=>void reload()}><RefreshCw size={15}/> Refresh</button>
        </header>
        {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
        {notice && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">{notice}</p>}
        {data?.owner && data.pages.map(page=><details key={page.id} className="rounded-xl border border-slate-200 bg-white p-4">
            <summary className="cursor-pointer text-sm font-semibold"><Settings2 className="mr-2 inline" size={16}/>{page.name} · {page.settings?.enabled?'Enabled':'Off'} · Production and payments</summary>
            <form className="mt-4 grid gap-4 text-sm font-semibold sm:grid-cols-2" onSubmit={e=>{
                e.preventDefault();const f=new FormData(e.currentTarget);
                void save({action:'settings',page_id:page.id,...Object.fromEntries(f),enabled:f.has('enabled')});
            }}>
                <label>Payment instructions<textarea className={field} name="payment" required rows={3} maxLength={600} defaultValue={page.settings?.payment}/></label>
                <label>Optional coffee tip instructions<textarea className={field} name="tip" rows={3} maxLength={300} placeholder="Defaults to the payment instructions" defaultValue={page.settings?.tip}/></label>
                <label className="self-center"><input type="checkbox" name="enabled" defaultChecked={page.settings?.enabled}/> Enable automatic video production</label>
                <button className={button} disabled={busy}>Save Page settings</button>
            </form>
        </details>)}
        {data && <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">{data.count} open {data.count===1?'project':'projects'}</h2>
            <select aria-label="Filter this list by Page" value={filter} onChange={e=>setFilter(e.target.value)} className={secondary}>
                <option value="all">All Pages</option>{data.pages.map(page=><option key={page.id} value={page.id}>{page.name}</option>)}
            </select>
        </div>}
        {!!rows.length&&<section className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
            {Object.entries(rows.reduce<Record<string,number>>((out,p)=>{const k=labels[p.phase];out[k]=(out[k]||0)+1;return out;},{})).map(([name,n])=>
                <div key={name} className="rounded-lg border bg-white p-3"><strong className="block text-xl">{n}</strong>{name}</div>)}
            <p className="col-span-full text-xs text-slate-500">Current list · {rows.reduce((n,p)=>n+(p.state.revisions||0),0)} revision requests · {rows.filter(p=>p.issue||p.sending_at).length} need attention</p>
        </section>}
        {!error && !rows.length && <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-600">
            {!data?'Loading projects…':!data.pages.length?'No production Pages configured for your account.':'No matching projects here. Approved scripts appear after assignment.'}
        </div>}
        {rows.map(p=>{
            const action=(name:string,extra:Record<string,unknown>={})=>save({action:name,id:p.id,page_id:p.page_id,revision:p.revision,...extra});
            const receiptUrl='/dashboard/workspace?view=receipts&contact_id='+p.contact_id;
            const doneUrl=receiptUrl+'&receipt_kind=done&video_order='+p.order_id;
            const needsAttention=['staff','uploads','failed','final','balance','playback'].includes(p.phase)||p.issue||p.sending_at;
            return <article key={p.id} className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div><Link prefetch={false} href={'/dashboard/contacts/'+p.contact_id+'?pageId='+p.page_id} className="text-lg font-bold hover:text-indigo-700">{p.customer||p.details['Business Name']||'Customer'} <ArrowUpRight className="inline" size={16}/></Link>
                        <p className="mt-1 text-sm text-slate-500">{data?.pages.find(pg=>pg.id===p.page_id)?.name} · {p.staff||'Unassigned'} · Script V{p.script_version}</p></div>
                    <span className={'rounded-full px-3 py-1 text-xs font-semibold '+(needsAttention?'bg-amber-100 text-amber-950':'bg-indigo-50 text-indigo-800')}>{labels[p.phase]}</span>
                </div>
                {p.issue && <p className="text-sm text-amber-900">{p.issue}</p>}
                <details className="rounded-lg bg-slate-50 p-3 text-sm" open={p.phase==='staff'}>
                    <summary className="cursor-pointer font-semibold">{p.state.hosted&&!p.state.approvalId?'Pending script and brief':'Approved script and brief'}</summary>
                    <p className="my-4 whitespace-pre-wrap break-words leading-6">{p.script}</p>
                    {Object.entries(p.details).map(([key,value])=><p className="break-words" key={key}><strong>{key}</strong> · {value}</p>)}
                </details>
                {p.state.feedback && <p className="break-words text-sm">Latest change · {p.state.feedback}</p>}
                {(p.state.resourceUrl||p.state.output) && <section className="grid gap-3 text-sm sm:grid-cols-2">
                    <div className="space-y-2 rounded-lg border border-slate-200 p-3">
                        <h3 className="font-semibold">Resource input · Staff only</h3>
                        {p.state.resourceUrl?<a className={secondary} href={p.state.resourceUrl} rel="noreferrer" target="_blank">Open Studio resource folder <ArrowUpRight size={15}/></a>:<span>Uploads closed</span>}
                    </div>
                    <div className="space-y-2 rounded-lg border border-slate-200 p-3">
                        <h3 className="font-semibold">Resource output · Customer preview</h3>
                        {p.state.output ? <a className={secondary} href={p.state.output} rel="noreferrer" target="_blank">Latest completed video <ArrowUpRight size={15}/></a> :
                            <p className="text-slate-500">The output link will appear when Studio finishes.</p>}
                    </div>
                </section>}
                <Link prefetch={false} className="block text-sm font-semibold text-indigo-700" href={receiptUrl}>Receipts & payments →</Link>
                {!p.state.hosted&&p.phase==='uploads' && <form className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50 p-4 text-sm" onSubmit={e=>{
                    e.preventDefault();
                    const values=Object.fromEntries(new FormData(e.currentTarget));
                    if (confirm('Submit the staff uploads to Studio for rendering?')) void action('ready',values);
                }}>
                    <h3 className="font-semibold text-indigo-950">Prepare the files for Studio</h3>
                    <p>Upload the media to the Studio resource folder. Wait for all files to finish uploading before you confirm.</p>
                    <label className="block">Production notes for Studio
                        <textarea name="notes" rows={3} maxLength={1500} defaultValue={p.state.notes} className={field} placeholder="Include file choices, usage permissions and editing directions."/>
                    </label>
                    <button type="submit" disabled={busy} className={button}>Files ready · Send to Studio</button>
                </form>}
                {p.sending_at ? <div className="space-y-2 text-sm">Delivery in progress or unconfirmed. Check Messenger before sending again.
                    {data?.owner && Date.now()-Date.parse(p.sending_at)>120000 && <button className={secondary} disabled={busy} onClick={()=>confirm('I checked Messenger and this message was not delivered. Retry?') && void action('release')}>Retry missing message</button>}</div> :
                !p.state.hosted&&p.phase==='staff' ? <div className="space-y-3 border-t pt-4 text-sm">
                    {!data?.serviceOrders && <p className="text-amber-900">New service orders require reviewed deals. Ask the Owner to enable them or link an existing order below.</p>}
                    {p.state.depositSent && <p>Deposit request sent. Verify the payment in Receipts.</p>}
                    <form className="flex flex-wrap items-end gap-2" onSubmit={e=>{
                        e.preventDefault();const f=new FormData(e.currentTarget);
                        const deposit=(e.nativeEvent as SubmitEvent).submitter?.getAttribute('value')==='deposit';
                        const amount=f.get('currency')+' '+f.get('amount');
                        if (confirm(deposit?'Ask the customer for a down payment of '+amount+'?':'Create an unpaid video order for '+amount+' and prepare the staff upload folder?')) void action(deposit?'deposit':'order',Object.fromEntries(f));
                    }}>
                        <label>Amount<input className={field} name="amount" inputMode="decimal" placeholder="0.00" required/></label>
                        <label>Currency<input name="currency" className={field} size={4} defaultValue="PHP" maxLength={3} pattern="[A-Z]{3}" required/></label>
                        {!p.state.depositSent && <button value="deposit" className={secondary} disabled={busy}>Request deposit</button>}
                        {data?.serviceOrders && <button value="order" className={button} disabled={busy}>Create order</button>}
                    </form>
                    {p.orders.map(o=><button key={o.id} className={secondary} disabled={busy} onClick={()=>confirm('Use this existing order and prepare the staff upload folder?') && void action('link',{order_id:o.id})}>Link {o.description} · {money(o.total_minor,o.currency)} · {o.id.slice(0,8)}</button>)}
                </div> : null}
                {p.order_id && p.orders.map(o=><p className="text-sm" key={o.id}>Order {o.id.slice(0,8)} · {money(o.total_minor,o.currency)} total · {money(o.paid_minor,o.currency)} verified · {money(Math.max(0,o.total_minor-o.paid_minor),o.currency)} outstanding</p>)}
                {p.state.hosted&&<div className="space-y-3 text-sm">
                    <p>Project {p.id.slice(0,8)} · {p.state.package==='poster'?'Video and poster':'Video'} · {p.state.revisions||0} revisions</p>
                    {p.state.binding&&<p className="break-all text-xs text-slate-600">Studio project {p.state.binding.project}</p>}
                    {['staff','uploads'].includes(p.phase)&&<Link prefetch={false} className={button} href={receiptUrl}>Open Close Deal and raw media</Link>}
                    {p.phase==='playback'&&p.state.playbackId&&<div className="space-y-2 rounded-lg bg-amber-50 p-4">
                        <a className={secondary} href={'https://drive.google.com/file/d/'+p.state.playbackId+'/view'} target="_blank" rel="noreferrer">Watch staff review copy</a>
                        <p>Check the full video, script, captions, rights, customer details and outstanding Studio QA items before sharing.</p>
                        <button className={button} disabled={busy} onClick={()=>confirm('All checks complete for this exact cut? Send the client preview?')&&void action('playback',{confirmed:true})}>Confirm checks and send preview</button>
                    </div>}
                    {p.phase==='final'&&<section className="space-y-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4">
                        <h3 className="font-semibold">Customer approved video V{p.state.version}</h3>
                        <p>Releasing outputs only leaves the Close Deal balance unchanged. Converting waits for a verified payment.</p>
                        <div className="flex flex-wrap gap-2">
                        {!p.state.held&&<>
                            <button className={button} disabled={busy} onClick={()=>confirm('Release all outputs without recording a payment?')&&void action('authorize',{mode:'only'})}>Approve outputs only</button>
                            <button className={secondary} disabled={busy} onClick={()=>confirm('Authorize release once this order is settled?')&&void action('authorize',{mode:'paid'})}>Convert to Done Deal and release</button>
                        </>}
                        <button disabled={busy} className={secondary} onClick={()=>void action('hold')}>{p.state.held?'Resume review':'Hold release'}</button>
                        </div>
                    </section>}
                    {p.phase==='settlement'&&<div className="flex flex-wrap gap-2">
                        <Link prefetch={false} className={button} href={doneUrl}>Open linked Done Deal payment</Link>
                        <button className={secondary} disabled={busy} onClick={()=>void action('cancel_decision')}>Cancel release request</button>
                    </div>}
                    {p.phase==='failed'&&p.state.retryPhase==='submit'&&p.state.reviewId&&!p.state.frozen&&<button className={secondary}
                        disabled={busy} onClick={()=>confirm('Use the current files for this submitted sale and resume production?')&&void action('reinspect',{confirmed:true})}>Check updated files and resume</button>}
                    {p.phase==='failed'&&p.state.retryPhase==='rendering'&&<button className={secondary} disabled={busy} onClick={()=>confirm('I checked Studio. Start a new billable render?')&&void action('rerender',{confirmed:true})}>Authorize a fresh render</button>}
                    <details><summary className="cursor-pointer font-semibold">Production history</summary>
                        {p.events?.map((ev,i)=><p key={i}>{new Date(ev.created_at).toLocaleString('en-PH',{timeZone:'Asia/Manila'})} · {ev.phase.replaceAll('_',' ')} {ev.version?'V'+ev.version:''} {ev.reminder?'Reminder':''} {ev.message_id?'· Telegram sent':''}</p>)}
                    </details>
                </div>}
                {!p.state.hosted&&p.phase==='final' && <button className={button} disabled={busy} onClick={()=>confirm('Finish staff review? This closes production only. Record payments separately in Receipts.') && void action('close')}><Check size={16}/> Finish staff review</button>}
                {(p.phase==='failed'||(p.phase==='rendering' && !p.state.hosted && !p.state.studio && p.issue && p.state.submittedAt &&
                    Date.now()-Date.parse(p.state.submittedAt)>=3600000)) && <form className="space-y-2 text-sm" onSubmit={e=>{
                        e.preventDefault();
                        if (confirm('Start a new attempt? Check Studio for existing work first.')) void action('retry',Object.fromEntries(new FormData(e.currentTarget)));
                    }}>
                    {p.state.resourceUrl && p.state.studio && !p.state.videoId && <label className="block">Updated production notes for Studio
                        <textarea className={field} name="notes" rows={3} maxLength={1500} defaultValue={p.state.notes}/>
                    </label>}
                    <button type="submit" className={secondary} disabled={busy}>Retry failed step</button>
                </form>}
                <button className="text-xs font-medium text-rose-700 underline" disabled={busy} onClick={()=>confirm('Stop future production messages and remove this project from the queue?') && void action('stop')}>Stop production</button>
            </article>;
        })}
        {data && data.count>50 && <div className="flex justify-between"><button className={secondary} disabled={!offset} onClick={()=>setOffset(offset-50)}>Previous</button><button className={secondary} disabled={offset+50>=data.count} onClick={()=>setOffset(offset+50)}>Next</button></div>}
    </div>;
}
