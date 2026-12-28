'use client';
import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
export default function VeoTelegramReminder() {
    const [linked, setLinked] = useState<boolean | null>(null), pathname = usePathname();
    const checkedAt = useRef<number | null>(null);
    useEffect(() => {
        const c = new AbortController();
        const completed = () => { c.abort(); checkedAt.current = Date.now(); setLinked(true); };
        if (typeof window !== 'undefined') window.addEventListener('veo:telegram-linked', completed);
        if (checkedAt.current === null || Date.now() - checkedAt.current >= 60000) void (async () => {
            try {
                const r = await fetch('/api/workspace/profile/telegram-link', { cache: 'no-store', signal: c.signal });
                const b = await r.json();
                if (r.ok && !c.signal.aborted && typeof b.linked === 'boolean') {
                    checkedAt.current = Date.now();
                    setLinked(b.linked);
                }
            } catch { /* Retry when the user returns to another page. */ }
        })();
        return () => {
            c.abort();
            if (typeof window !== 'undefined') window.removeEventListener('veo:telegram-linked', completed);
        };
    }, [pathname]);
    if (linked !== false) return null;
    return <aside role="status" className="m-4 space-y-2 rounded border border-amber-200 bg-amber-50 p-4 text-sm text-slate-900">
        <p className="font-semibold">Please reconnect your Telegram account</p>
        <p>Send <code>/link</code> to @Jaucianbot in a private chat. Enter the code in your VEO profile within 10 minutes. Never share it in a group.</p>
        <div className="flex flex-wrap gap-4">
            <a className="underline font-semibold" href="https://t.me/Jaucianbot" target="_blank" rel="noreferrer">Open Jaucian</a>
            <Link className="underline font-semibold" href="/dashboard/workspace?view=profile">Enter code in my profile</Link>
        </div>
    </aside>;
}
