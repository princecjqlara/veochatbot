'use client';
import { useCallback, useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { subscribeLocalContactUpdates } from '@/lib/local-contact-events';
export default function Demo() {
    const { data: session } = useSession();
    const [page, setPage] = useState(''), [pages, setPages] = useState<Array<{id:string;name:string}>>([]);
    const [contacts, setContacts] = useState<Array<{id:string;name:string}>>([]), [error, setError] = useState(''), [updated, setUpdated] = useState('');
    const load = useCallback(async () => {
        try {
            const response = await fetch('/api/workspace/contacts' + (page ? '?page_id='+encodeURIComponent(page) : ''), { cache:'no-store' });
            const result = await response.json();if(!response.ok)throw Error(result.error || 'Contacts unavailable');
            setPages(result.pages || []);setContacts(result.items || []);setUpdated(new Date().toLocaleTimeString());setError('');
        } catch (e: any) { setError(e.message); }
    }, [page]);
    useEffect(() => { if(session?.user?.id)void load(); }, [session?.user?.id,load]);
    useEffect(() => page ? subscribeLocalContactUpdates(page, () => void load()) : undefined, [page,load]);
    const save = async (id: string, name: string) => {
        const response = await fetch('/api/local-test/demo',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({page_id:page,contact_id:id,name})});
        const result=await response.json();if(!response.ok)setError(result.error || 'Save failed');else void load();
    };
    return <main style={{maxWidth:840,margin:'48px auto',padding:24,color:'#172033',background:'#fff',borderRadius:16}}>
        <p style={{color:'#08776b',fontWeight:700}}>LOCAL LAPTOP TEST</p><h1 style={{fontSize:32,fontWeight:700}}>VEO contact updates</h1>
        <p style={{margin:'12px 0 24px'}}>Open this page in two signed-in sessions. Select the same Page and edit a name to see the other session refresh.</p>
        {!session?.user?.id ? <p><Link href="/" style={{color:'#08776b',textDecoration:'underline'}}>Sign in with a pilot account</Link>. Account details are in the local accounts file.</p> : <>
            <p>Signed in as {session.user.email}. <Link href="/dashboard" style={{color:'#08776b'}}>Open dashboard</Link></p>
            <label style={{display:'block',margin:'20px 0'}}>Page <select aria-label="Page" value={page} onChange={event=>setPage(event.target.value)} style={{marginLeft:12,padding:8,border:'1px solid #ccd4df',maxWidth:'80%'}}>
                <option value="">Choose a Page</option>{pages.map(value=><option key={value.id} value={value.id}>{value.name}</option>)}
            </select></label>
            <p aria-live="polite">Last refresh: {updated || 'Loading'}</p>
            {page && <ul style={{marginTop:16}}>{contacts.map(contact=><li key={contact.id} style={{padding:'12px 0',borderBottom:'1px solid #edf0f4'}}>
                <form onSubmit={event=>{event.preventDefault();const data=new FormData(event.currentTarget);void save(contact.id,String(data.get('name')));}} style={{display:'flex',gap:12}}>
                    <input aria-label={'Name for '+contact.id} name="name" defaultValue={contact.name || ''} key={contact.id+contact.name} maxLength={120} required style={{flex:1,padding:8,border:'1px solid #ccd4df',borderRadius:6}}/>
                    <button type="submit" style={{background:'#08776b',color:'white',padding:'8px 16px',borderRadius:6}}>Save</button>
                </form></li>)}</ul>}
        </>}
        {error && <p role="alert" style={{color:'#b42318',marginTop:20}}>{error}</p>}
        <p style={{marginTop:32,color:'#667085'}}>Test data only. Scheduled jobs and external integrations are disabled.</p>
    </main>;
}
