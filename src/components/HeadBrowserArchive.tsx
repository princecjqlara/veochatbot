'use client';

import { browserArchiveEnabled } from '@/lib/browser-archive-policy';
import { useEffect, useState } from 'react';
import { acknowledgeBrowserArchive, pendingBrowserArchive, readCalendarPackets, saveBrowserArchive } from '@/lib/head-browser-store';

export default function HeadBrowserArchive({actor, calendar = false}: {actor: string; calendar?: boolean}) {
    const enabled = browserArchiveEnabled(calendar);
    const [status, setStatus] = useState('Checking browser archive');
    const [exporting, setExporting] = useState(false);
    async function exportCalendar() {
        setExporting(true);
        try {
            const parts: BlobPart[] = [];
            await readCalendarPackets(actor, async packet => {
                const response = await fetch('/api/workspace/calendar-archive?download=1', {
                    method:'POST',headers:{'X-Veo-Archive':'1','X-Archive-Id':packet.id},
                    body:packet.bytes,cache:'no-store'
                });
                if (!response.ok) throw Error('Calendar export unavailable');
                parts.push(await response.blob(), '\n');
            });
            if (!parts.length) { setStatus('No calendar batches saved on this device yet.'); return; }
            const url = URL.createObjectURL(new Blob(parts,{type:'application/x-ndjson'}));
            const link = document.createElement('a');
            link.href = url;
            link.download = 'head-calendar-history.ndjson';
            link.click();
            setTimeout(() => URL.revokeObjectURL(url),60000);
        } catch { setStatus('Calendar export could not be completed.'); }
        finally { setExporting(false); }
    }
    useEffect(() => {
        if (!enabled) return;
        let closed = false, timer: ReturnType<typeof setTimeout>;
        const controller = new AbortController();
        const deviceStore = calendar ? actor + ':calendar' : actor;
        let nextPage = 0;
        let emptyPages = 0;
        async function sync() {
            const pending = await pendingBrowserArchive(deviceStore);
            const headers: Record<string, string> = { 'X-Veo-Archive': '1' };
            if (pending) headers['X-Archive-Id'] = pending.id;
            const response = await fetch(calendar ? '/api/workspace/calendar-archive?page=' + nextPage : '/api/workspace/browser-archive', {method:'POST', headers,
                body: pending?.bytes, signal:controller.signal, cache:'no-store'});
            if (!response.ok) throw Error('Archive service unavailable');
            const id = response.headers.get('X-Archive-Id');
            if (id) {
                const bytes = await response.arrayBuffer();
                if (closed) return 60000;
                await saveBrowserArchive(deviceStore, {id, bytes});
                if (!closed) setStatus('Saved on this device. Verifying the browser copy.');
                return 100;
            }
            const result = await response.json();
            if (result.skipped === 'disabled') {
                closed = true;
                setStatus('Automatic transfers are paused.');
                return 0;
            }
            if (calendar && id === null && !pending && result.queue_empty) {
                nextPage++;
                if (++emptyPages < result.page_count) return 2000;
                emptyPages = 0;
            }
            if (pending && result.archived_rows > 0) {
                await acknowledgeBrowserArchive(deviceStore, pending.id);
                if (!closed) setStatus('Verified browser archive · ' + result.archived_rows + ' records moved in the last batch');
                emptyPages = 0;
                return result.deferred ? 60000 : 2000;
            }
            if (pending && result.queue_empty) await acknowledgeBrowserArchive(deviceStore, pending.id);
            if (!closed) setStatus(result.deferred ? 'Archiving paused while the database is busy' : 'Browser archive ready');
            return calendar || result.scans ? 30000 : 180000;
        }
        async function tick() {
            if (closed) return;
            let delay = 60000;
            try {
                if (navigator.onLine) {
                    if (navigator.locks) await navigator.locks.request('veo-head-archive:' + deviceStore, {ifAvailable:true},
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
    }, [actor, calendar, enabled]);
    if (!enabled && !calendar) return null;
    return <p role="status" className="px-4 pt-2 text-xs text-slate-600">{enabled && <>{calendar && 'Calendar history - '}{status}</>}{calendar && <button type="button" className="ml-2 underline" disabled={exporting} onClick={exportCalendar}>{exporting ? 'Exporting...' : 'Export saved calendar history'}</button>}</p>;
}
