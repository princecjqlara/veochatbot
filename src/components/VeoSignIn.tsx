'use client';
import { useSession, signIn, signOut } from 'next-auth/react';
import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { MessageCircle, ArrowRight } from 'lucide-react';
import { signInErrorMessage } from '@/lib/veo-sign-in-errors';
const pilotOwner = 'pilot-owner@veo.test';
export default function VeoSignIn() {
    const pilot = process.env.NEXT_PUBLIC_VEO_LOCAL_TEST === 'true';
    const { status, data: session, update } = useSession(), router = useRouter(), params = useSearchParams();
    const [error, setError] = useState(''), [busy, setBusy] = useState(false);
    const accountFile = useRef<HTMLInputElement>(null);
    async function submit(email: string, password: string) {
        setBusy(true);
        setError('');
        try {
            const result = await signIn('credentials', { email, password, redirect: false, callbackUrl: '/dashboard/workspace' });
            if (result?.ok && !result.error) router.push('/dashboard/workspace');
            else if (pilot && result?.error === 'CredentialsSignin') {
                setError('The test email and password didn’t match. Choose accounts.json above to sign in as the local Owner.');
            } else setError(signInErrorMessage(result?.error));
        } catch { setError(signInErrorMessage('NetworkUnavailable')); }
        finally { setBusy(false); }
    }
    async function signInFromOwnerFile(file: File) {
        if (!pilot || window.location.origin !== 'http://127.0.0.1:3210') {
            setError('Open the local test app at http://127.0.0.1:3210 first.');
            return;
        }
        setBusy(true);
        try {
            if (file.name.toLowerCase() !== 'accounts.json' || file.size > 65536) throw Error();
            const records = JSON.parse(await file.text());
            const owner = Array.isArray(records) && records.find(record => record?.email === pilotOwner);
            if (!owner || typeof owner.password !== 'string' || !owner.password) throw Error();
            await submit(pilotOwner, owner.password);
        } catch {
            setError('Select the original accounts.json file from the local VEO test folder.');
        } finally { setBusy(false); }
    }
    useEffect(() => {
        if (status !== 'authenticated') return;
        if (session?.user.workspaceUnavailable) { setError(signInErrorMessage('DatabaseUnavailable')); return; }
        if (!session?.user.id) { void signOut({ callbackUrl: '/' }); return; }
        router.replace('/dashboard/workspace');
    }, [status, router, session?.user.id, session?.user.workspaceUnavailable]);
    const retrySession = session?.user.workspaceUnavailable ? <button type="button" disabled={busy} className="mt-3 text-sm underline disabled:opacity-50" onClick={async () => { setBusy(true);setError('');try { await update(); } catch { setError(signInErrorMessage('NetworkUnavailable')); } finally { setBusy(false); } }}>Retry sign-in status</button> : null;
    return <main className="flex min-h-[100dvh] items-center justify-center px-4 py-10 text-slate-900"><section className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-10"><div className="mb-8 flex items-center gap-3"><span className="rounded-xl bg-slate-900 p-3 text-white"><MessageCircle aria-hidden="true" className="h-6 w-6" /></span><div><p className="text-lg font-bold tracking-tight">VEO</p><p className="text-xs text-slate-500">CJ Lara’s workspace</p></div></div><h1 className="text-3xl font-bold tracking-tight">Welcome back</h1>
        {pilot ? <div className="my-5 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
            <p className="font-semibold">Local test database</p>
            <p className="mt-1">For Owner access, select <code className="break-all">D:\VEO-Local-Test\accounts.json</code>. Your browser reads the file locally and signs in with the test Owner credentials.</p>
            <input ref={accountFile} type="file" accept=".json" hidden aria-label="Local Owner account file" onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void signInFromOwnerFile(file);
            }} />
            <button type="button" disabled={busy} onClick={() => accountFile.current?.click()}
                className="mt-3 w-full rounded-lg border border-amber-700 bg-white p-2 font-semibold hover:bg-amber-100 disabled:opacity-50">
                Sign in with Owner file
            </button>
            <p className="mt-3 text-xs">For your regular VEO account, <a className="underline" href="https://veoworkspace2.vercel.app/" rel="noreferrer">open the live workspace</a>.</p>
        </div> : <>
            {process.env.NEXT_PUBLIC_VEO_LIVE_DEV === 'true' && <p className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
                <strong>Live VEO database</strong> · Use your regular VEO account. Changes here affect the live workspace.
            </p>}
            <p className="mb-7 mt-3 text-sm leading-6 text-slate-500">Sign in with your administrator-created account, then confirm your Telegram username.</p>
        </>}
        <form className="space-y-5" aria-busy={busy} onSubmit={async e => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const email = String(f.get('email') ?? '').trim();
            const password = String(f.get('password') ?? '');
            await submit(email, pilot && email.toLowerCase() === pilotOwner ? password.trim() : password);
        }}><label className="block text-sm font-medium">Email<input className="input-wireframe mt-2 h-12" name="email" type="email" defaultValue={pilot ? pilotOwner : undefined} autoComplete={pilot ? "off" : "username"} placeholder="you@example.com" required /></label><label className="block text-sm font-medium">Password<input className="input-wireframe mt-2 h-12" name="password" type="password" autoComplete={pilot ? "off" : "current-password"} required /></label><button disabled={busy} className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 p-3 text-sm font-semibold text-white transition-colors hover:bg-slate-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 disabled:opacity-50">{busy ? 'Signing in…' : 'Sign in'}<ArrowRight aria-hidden="true" className="h-4 w-4" /></button></form>{(error || params.get('error')) && <p role="alert" className="mt-5 rounded-lg border border-red-200 bg-red-50 p-3 text-sm leading-6 text-red-700">{error || signInErrorMessage(params.get('error'))}</p>}{retrySession}<p className="mt-7 border-t border-slate-100 pt-5 text-xs leading-5 text-slate-500">Your account permissions are applied automatically after sign-in.</p></section></main>;
}
