'use client';

import { useSession, signOut } from 'next-auth/react';
import { useRouter, usePathname } from 'next/navigation';
import { Suspense, useContext, useEffect, useState } from 'react';
import { VideoEnabled } from '@/components/Providers';
import { startAdaptivePolling } from '@/lib/adaptive-polling';
import Link from 'next/link';
import { LogOut, Menu, MessageCircle, X } from 'lucide-react';
import VeoTelegramProfile from '@/components/VeoTelegramProfile';
import VeoTelegramReminder from '@/components/VeoTelegramReminder';
import VeoDashboardNavigation from '@/components/VeoDashboardNavigation';
import VeoDashboardBreadcrumb from '@/components/VeoDashboardBreadcrumb';

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
    const { data: session, status, update } = useSession();
    const router = useRouter(), pathname = usePathname();
    const [navigationOpen, setNavigationOpen] = useState(false);
    const [videoTasks,setVideoTasks]=useState(0);
    const videoEnabled = useContext(VideoEnabled);
    useEffect(()=>{
        setVideoTasks(0);
        if (!videoEnabled || !session?.user?.role || !session.user.telegramProfileConfirmed || session.user.suspension || session.user.workspaceUnavailable) return;
        return startAdaptivePolling(async signal=>{
            const result=await fetch('/api/workspace/video?count=1',{cache:'no-store',signal});
            if (!result.ok) throw Error('Count unavailable');
            const {count}=await result.json();
            if(!signal.aborted)setVideoTasks(count || 0);
        },{intervalMs:90000,maxDelayMs:600000,immediate:true});
    },[videoEnabled,session?.user?.role,session?.user?.id,session?.user?.telegramProfileConfirmed,session?.user?.suspension,session?.user?.workspaceUnavailable]);
    const [reconnecting, setReconnecting] = useState(false), [connectionError, setConnectionError] = useState('');
    async function reconnect() {
        setReconnecting(true);setConnectionError('');
        try {
            const refreshed = await update();
            if (refreshed?.user.workspaceUnavailable) setConnectionError('The connection is still unavailable. Please try again shortly.');
        } catch { setConnectionError('The connection is still unavailable. Please try again shortly.'); }
        finally { setReconnecting(false); }
    }
    const adsBlocked = !!session?.user.role && !['owner', 'team_leader'].includes(session.user.role) && pathname.startsWith('/dashboard/ad-');
    useEffect(() => { if (adsBlocked) router.replace('/dashboard/workspace'); }, [adsBlocked, router]);
    useEffect(() => {
        if (status === 'authenticated' && !session?.user.id && !session?.user.suspension) { void signOut({ callbackUrl: '/' }); return; }
        if (status === 'unauthenticated') router.push('/');
    }, [status, router, session?.user.id, session?.user.suspension]);
    useEffect(() => { setNavigationOpen(false); }, [pathname]);
    useEffect(() => {
        if (!navigationOpen || typeof document === 'undefined') return;
        const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setNavigationOpen(false); };
        document.addEventListener('keydown', closeOnEscape);
        return () => document.removeEventListener('keydown', closeOnEscape);
    }, [navigationOpen]);

    if (status !== 'authenticated' || !session) return <div className="flex min-h-screen items-center justify-center bg-slate-50"><p role="status" className="text-sm text-slate-600">{status === 'loading' ? 'Loading your workspace…' : 'Returning to sign in…'}</p></div>;
    if (session.user.suspension) return <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6"><section role="alert" className="w-full max-w-lg space-y-4 rounded-xl border border-red-200 bg-white p-6"><h1 className="text-xl font-semibold">Account suspended</h1><p className="text-sm">{session.user.suspension.reason}</p><p className="text-sm">{session.user.suspension.ends_at ? 'Scheduled to end: ' + new Date(session.user.suspension.ends_at).toLocaleString('en-PH', { timeZone: 'Asia/Manila' }) + ' PHT.' : 'A Manager or Team Leader must lift this suspension.'} Contact your supervisor for help.</p><button type="button" className="text-sm underline" onClick={() => void signOut({ callbackUrl: '/' })}>Sign out</button></section></main>;
    if (session.user.workspaceUnavailable) return <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6"><section role="alert" className="w-full max-w-lg space-y-4 rounded-xl border bg-white p-6"><h1 className="text-xl font-semibold">VEO is temporarily unavailable</h1><p className="text-sm">We could not connect to the workspace database. Your sign-in is retained. Reconnect to check access again.</p>{connectionError && <p className="text-sm text-red-700">{connectionError}</p>}<div className="flex flex-wrap gap-4"><button type="button" disabled={reconnecting} className="rounded bg-slate-900 px-4 py-2 text-sm text-white disabled:opacity-40" onClick={() => void reconnect()}>{reconnecting ? 'Reconnecting…' : 'Reconnect'}</button><button type="button" className="text-sm underline" onClick={() => void signOut({ callbackUrl: '/' })}>Sign out</button></div></section></main>;
    if (adsBlocked) return <p role="status" className="p-6">Returning to your workspace…</p>;
    if (session.user.role && !session.user.telegramProfileConfirmed) return <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6"><section className="w-full max-w-lg"><VeoTelegramProfile confirmation /><button className="mx-auto mt-4 block text-sm text-slate-600 underline" onClick={() => void signOut({ callbackUrl: '/' })}>Sign out</button></section></main>;

    return <div className="min-h-screen md:flex">
        <a href="#main-content" className="skip-link">Skip to content</a>
        <aside className="dashboard-sidebar shrink-0 border-b border-slate-200 bg-white md:sticky md:top-0 md:flex md:h-[100dvh] md:w-64 md:flex-col md:border-b-0 md:border-r">
            <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
                <Link href={session.user.role ? '/dashboard/workspace' : '/dashboard'} prefetch={false} className="flex items-center gap-3 font-bold text-slate-900"><span className="rounded-xl bg-slate-900 p-2.5 text-white"><MessageCircle aria-hidden="true" className="h-5 w-5" /></span><span className="text-lg tracking-tight">VEO<span className="block text-[10px] font-medium uppercase tracking-[0.18em] text-slate-400">Workspace</span></span></Link>
                <button type="button" aria-label={navigationOpen ? 'Close menu' : 'Open menu'} aria-expanded={navigationOpen} aria-controls="dashboard-menu" onClick={() => setNavigationOpen(!navigationOpen)} className="flex items-center gap-2 rounded border border-slate-200 px-3 py-2 text-sm md:hidden">{navigationOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}Menu</button>
            </div>
            <div id="dashboard-menu" className={`${navigationOpen ? 'flex' : 'hidden'} min-h-0 flex-1 flex-col md:flex`}>
                <div className="flex-1 overflow-y-auto"><Suspense fallback={<p className="p-4 text-sm text-slate-500">Loading menu…</p>}><VeoDashboardNavigation role={session.user.role} onNavigate={() => setNavigationOpen(false)} /></Suspense></div>
                <div className="space-y-3 border-t border-slate-200 p-4">
                    <div className="min-w-0"><p className="truncate text-sm font-semibold text-slate-900">{session.user.name || 'My account'}</p><p className="truncate text-xs text-slate-500">{session.user.email || ''}</p></div>
                    <button type="button" onClick={() => void signOut({ callbackUrl: '/' })} className="flex w-full items-center justify-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-600 hover:bg-slate-50"><LogOut className="h-4 w-4" />Sign out</button>
                </div>
            </div>
        </aside>
        <div className="min-w-0 flex-1">
            <header className="flex min-h-16 items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 sm:px-6 lg:px-8">
                <Suspense fallback={<span className="text-sm text-slate-500">Workspace</span>}><VeoDashboardBreadcrumb role={session.user.role} /></Suspense>
                {videoTasks>0 && <Link prefetch={false} role="status" href="/dashboard/video" className="ml-auto mr-3 rounded-full bg-amber-100 px-3 py-1.5 text-xs font-semibold text-amber-950">Video tasks · {videoTasks}</Link>}
                <div className="flex shrink-0 items-center gap-3 text-xs text-slate-500"><span className="hidden sm:inline">Philippine time</span><span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 font-medium capitalize text-slate-600">{session.user.role?.replaceAll('_', ' ') || 'My account'}</span></div>
            </header>
            <main key={session.user.id} id="main-content" tabIndex={-1} className="dashboard-content min-w-0 px-4 py-6 outline-none sm:px-6 lg:px-8 lg:py-8">
                {['member', 'manager', 'team_leader'].includes(session.user.role || '') && <VeoTelegramReminder />}
                {children}
            </main>
        </div>
    </div>;
}
