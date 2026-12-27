'use client';
import {useRef, useState} from 'react';
import {serviceDate, serviceQuote, type Billing, type ServiceDraft, type ServiceTerm} from '@/lib/veo-service-orders';

const field = 'block w-full rounded-lg border border-slate-300 bg-white p-2 text-sm';
const primary = 'rounded-lg bg-indigo-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-40';
const today = () => new Date(Date.now()+8*3600000).toISOString().slice(0,10);
const money = (n:number,c:string) => new Intl.NumberFormat('en-PH',{style:'currency',currency:c}).format(n/100);
type Intent = 'later' | 'closed' | 'done';
type Props = { profile:any; seller:string; onSaved:(order:any,intent:Intent)=>void; setBusy:(busy:boolean)=>void };

function preview(draft:ServiceDraft) {
    try { return serviceQuote(draft); } catch { return null; }
}

export default function VeoServiceOrder({profile,seller,onSaved,setBusy}:Props) {
    const [draft,setDraft] = useState<ServiceDraft>({service_name:'',billing:'once',rate:'',currency:'PHP',months:'3',starts_on:today()});
    const [intent,setIntent] = useState<Intent>('later');
    const [error,setError] = useState('');
    const locked = useRef<{key:string;id:string} | null>(null);
    const saving = useRef(false);
    const terms:ServiceTerm[] = profile.service_terms || [];
    const subscriptions = terms.filter(t=>t.billing==='monthly'&&t.period_no===1);
    const quote = preview(draft);
    const patch = (values:Partial<ServiceDraft>) => {setDraft(previous=>({...previous,...values}));setError('');};
    async function save(next?:{root_id:string;period_no:number}) {
        if(saving.current)return;
        saving.current=true;setBusy(true);setError('');
        try {
            if(!next){
                if(!draft.service_name.trim())throw Error('Enter the service name.');
                serviceQuote(draft);
            }
            const input = {action:'service_order',contact_id:profile.contact.id,seller_id:seller,...(next||draft)};
            const key = JSON.stringify(input);
            if(locked.current&&locked.current.key!==key)throw Error('The previous save is unconfirmed. Reload the client to check their orders before changing the details.');
            locked.current ||= {key,id:crypto.randomUUID()};
            const response = await fetch('/api/workspace/deal-reviews',{method:'POST',headers:{'Content-Type':'application/json'},
                body:JSON.stringify({...input,request_id:locked.current.id})});
            const body = await response.json();
            if(!response.ok){
                if(response.status<500)locked.current=null;
                throw Error(body.error||'Could not save this order.');
            }
            if(!body.order?.id||body.order.seller_id!==seller||body.order.contact_id!==profile.contact.id)
                throw Error('Order save could not be confirmed. Check the client before retrying.');
            onSaved(body.order,intent);
        } catch(e:any){setError(e.message);}
        finally{saving.current=false;setBusy(false);}
    }

    return <section className="space-y-4" aria-label="Create a service order">
        <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm">Payment plan<select className={field} value={intent} onChange={e=>setIntent(e.target.value as Intent)}>
                <option value="later">Service first · no payment yet</option>
                <option value="closed">Down payment · Close Deal</option>
                <option value="done">Full payment · Done Deal</option>
            </select></label>
            <p className="self-center text-sm text-slate-600">{intent==='later'
                ? 'Save an unpaid order now. Add a receipt when the client pays.'
                : 'Save the order first, then submit the payment and three photos for verification.'}</p>
        </div>
        {error&&<p role="alert" className="text-sm text-red-700">{error}</p>}
        {subscriptions.map(root=>{
            const issued=terms.filter(t=>t.root_id===root.root_id);
            const period=Math.max(...issued.map(t=>t.period_no))+1;
            const order=profile.orders.find((o:any)=>o.id===root.root_id);
            if(!order)return null;
            return <article key={root.root_id} className="space-y-2 rounded-lg border bg-slate-50 p-3 text-sm">
                <h4 className="font-semibold">{root.service_name} · {money(root.unit_minor,order.currency)} / month</h4>
                <p>{root.starts_on} through {serviceDate(root.starts_on,root.months,true)} · {issued.length} of {root.months} months billed</p>
                {period<=root.months?<button type="button" className="font-medium text-indigo-700 underline"
                    onClick={()=>save({root_id:root.root_id,period_no:period})}>
                    Create month {period} order · {serviceDate(root.starts_on,period-1)}
                </button>:<p>All months billed</p>}
            </article>;
        })}
        <h3 className="border-t pt-3 font-semibold">New service</h3>
        <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm">Service description<input className={field} maxLength={300} value={draft.service_name}
                placeholder="e.g. Monthly video editing" onChange={e=>patch({service_name:e.target.value})}/></label>
            <label className="text-sm">Billing<select className={field} value={draft.billing} onChange={e=>patch({billing:e.target.value as Billing})}>
                <option value="once">One-time service</option>
                <option value="monthly">Monthly subscription · bill each month</option>
                <option value="term">Monthly subscription · bill entire term</option>
            </select></label>
            <label className="text-sm">{draft.billing==='once'?'Order price':'Monthly rate'}<input className={field}
                inputMode="decimal" placeholder="0.00" value={draft.rate} onChange={e=>patch({rate:e.target.value})}/></label>
            <label className="text-sm">Currency<input className={field} maxLength={3} value={draft.currency}
                onChange={e=>patch({currency:e.target.value.toUpperCase()})}/></label>
            <label className="text-sm">Service start date<input type="date" className={field} value={draft.starts_on}
                onChange={e=>patch({starts_on:e.target.value})}/></label>
            {draft.billing!=='once'&&<label className="text-sm">Duration in months<input type="number" min={1} max={120} step={1}
                className={field} value={draft.months} onChange={e=>patch({months:e.target.value})}/></label>}
        </div>
        {quote&&<div className="space-y-1 rounded-lg bg-indigo-50 p-3 text-sm" aria-live="polite">
            <p className="font-semibold">Order amount · {money(quote.invoice,quote.currency)}</p>
            {draft.billing!=='once'&&<p>{quote.months} {quote.months===1?'month':'months'} · {draft.starts_on} through {quote.end}
                {' · '}{money(quote.total,quote.currency)} total for the term</p>}
            {draft.billing==='monthly'&&<p>Only month 1 is billed now. Return here to create each following month.</p>}
        </div>}
        <button type="button" className={primary} onClick={()=>save()}>{intent==='later'?'Save unpaid order':'Save order and add payment'}</button>
        <p className="text-xs text-slate-600">No automatic charges or renewals. Saving an order alone records no payment or commission.</p>
    </section>;
}
