'use client';

import { useEffect, useState } from 'react';
import { acknowledgeBrowserArchive, pendingBrowserArchive, saveBrowserArchive } from '@/lib/head-browser-store';

export default function HeadBrowserArchive({actor}: {actor: string}) {
    const [status, setStatus] = useState('Checking browser archive');
    useEffect(() => {
        let closed = false, timer: ReturnType<typeof setTimeout>;
        const controller = new AbortController();
        async function sync() {
            const pending = await pendingBrowserArchive(actor);
            const headers: Record<string, string> = { 'X-Veo-Archive': '1' };
            if (pending) headers['X-Archive-Id'] = pending.id;
            const response = await fetch('/api/workspace/browser-archive', {method:'POST', headers,
                body: pending?.bytes, signal:controller.signal, cache:'no-store'});
            if (!response.ok) throw Error('Archive service unavailable');
            const id = response.headers.get('X-Archive-Id');
            if (id) {
                const bytes = await response.arrayBuffer();
                if (closed) return 60000;
                await saveBrowserArchive(actor, {id, bytes});
                if (!closed) setStatus('Saved on this device. Verifying the browser copy.');
                return 1500;
            }
            const result = await response.json();
            if (pending && result.archived_rows > 0) {
                await acknowledgeBrowserArchive(actor, pending.id);
                if (!closed) setStatus('Verified browser archive · ' + result.archived_rows + ' records moved in the last batch');
                return 15000;
            }
            if (pending && result.queue_empty) await acknowledgeBrowserArchive(actor, pending.id);
            if (!closed) setStatus(result.deferred ? 'Archiving paused while the database is busy' : 'Browser archive ready');
            return result.scans ? 30000 : 180000;
        }
        async function tick() {
            if (closed) return;
            let delay = 60000;
            try {
                if (navigator.onLine) {
                    if (navigator.locks) await navigator.locks.request('veo-head-archive:' + actor, {ifAvailable:true},
                        async lock => { if (lock) delay = await sync(); });
                    else delay = await sync();
                }
            } catch (error) {
                if (!closed) setStatus(error instanceof DOMException && error.name === 'QuotaExceededError'
                    ? 'Device storage full. New batches stay in the database.'
                    : 'Browser archive paused. Retrying automatically.');
            } finally {
                if (!closed) timer = setTimeout(tick, delay);
            }
        }
        void tick();
        return () => { closed = true; controller.abort(); clearTimeout(timer); };
    }, [actor]);
    return <p role="status" className="px-4 pt-2 text-xs text-slate-600">{status}</p>;
}
