'use client';

import { useEffect, useRef, useState } from 'react';
import { Clapperboard, Loader2 } from 'lucide-react';

type Connection = {
    url: string; configured: boolean; revision: number; updatedAt: string | null;
    workerConfigured: boolean; pages: number; stages: string[];
};
type Health = {
    version: string; online: boolean; videoReady: boolean; scriptReady: boolean; actions: number;
};
type Action = 'test' | 'save';
const endpoint = '/api/workspace/studio';
const field = 'mt-2 block w-full border border-black bg-white p-3 font-mono text-sm font-normal disabled:bg-gray-50';
const button = 'inline-flex items-center justify-center gap-2 border-2 border-black px-4 py-2 font-bold disabled:cursor-not-allowed disabled:opacity-50';

export default function VeoStudioSettings() {
    const [connection, setConnection] = useState<Connection | null>(null);
    const [url, setUrl] = useState('');
    const keyField = useRef<HTMLInputElement>(null);
    const [entered, setEntered] = useState(false);
    const [busy, setBusy] = useState<Action | null>(null);
    const [result, setResult] = useState<{ action: Action; health: Health } | null>(null);
    const [error, setError] = useState('');
    const [reload, setReload] = useState(0);
    const [hidden, setHidden] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        async function load() {
            try {
                const res = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
                if (controller.signal.aborted) return;
                if (res.status === 403 || res.status === 401) return setHidden(true);
                if (!res.ok) throw Error();
                const data: Connection = await res.json();
                if (controller.signal.aborted) return;
                setConnection(data);
                setUrl(data.url);
                setError('');
            } catch {
                if (!controller.signal.aborted) setError('Could not load the Studio connection.');
            }
        }
        void load();
        return () => controller.abort();
    }, [reload]);

    const savedKeyAvailable = connection?.configured && url.trim() === connection.url;
    function clearKey() {
        if (keyField.current) keyField.current.value = '';
        setEntered(false);
    }
    async function submit(action: Action) {
        if (!connection || busy || !url.trim()) return;
        const key = keyField.current?.value.trim() || '';
        if (!key && (action === 'save' || !savedKeyAvailable)) return;
        setBusy(action);
        setError('');
        setResult(null);
        try {
            const res = await fetch(endpoint, {
                method: 'POST', cache: 'no-store', redirect: 'error',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, url: url.trim(), key, revision: connection.revision })
            });
            if (res.status === 403 || res.status === 401) {
                clearKey();
                setHidden(true);
                return;
            }
            const data = await res.json();
            if (!res.ok) {
                if (res.status === 409 && typeof data.error === 'string' && data.error.startsWith('Settings changed.')) {
                    clearKey();
                    setConnection(null);
                    setError('The saved connection changed. Reload before trying again.');
                } else {
                    setError(typeof data.error === 'string' && !(key && data.error.includes(key))
                        ? data.error : 'Check the Studio URL and API key.');
                }
                return;
            }
            if (action === 'save') {
                setConnection(data);
                setUrl(data.url);
                clearKey();
            }
            setResult({ action, health: data.health });
        } catch {
            setError(action === 'save' ? 'Save unconfirmed. Refresh Settings to check before retrying.' : 'Studio could not be reached. Try again.');
        } finally {
            setBusy(null);
        }
    }

    if (hidden || (!connection && !error)) return null;
    const health = result?.health;
    return (
        <section className="wireframe-card mb-6" aria-labelledby="studio-heading">
            <div className="mb-4 flex flex-wrap items-center gap-3 border-b-2 border-black pb-4">
                <Clapperboard className="h-5 w-5" aria-hidden="true" />
                <h2 id="studio-heading" className="text-xl font-bold uppercase">Studio connection</h2>
                {connection && <span className="badge-wireframe ml-auto">{connection.configured ? 'Key saved' : 'No saved key'}</span>}
            </div>
            {connection ? <>
                <p className="mb-4 text-sm text-gray-700">Test the Studio API or replace its credentials. Saving a connection does not start jobs or enable automation.</p>
                <form onSubmit={event => { event.preventDefault(); void submit('test'); }} autoComplete="off">
                    <fieldset disabled={!!busy} className="grid min-w-0 gap-4 md:grid-cols-2">
                        <label className="min-w-0 text-sm font-bold">Studio API base URL
                            <input type="url" required value={url} spellCheck={false} autoCapitalize="none" className={field}
                                placeholder="https://…/functions/v1/studio"
                                onChange={event => { setUrl(event.target.value); setResult(null); setError(''); clearKey(); }} />
                        </label>
                        <label className="min-w-0 text-sm font-bold">API key
                            <input ref={keyField} type="password" autoComplete="new-password" spellCheck={false} className={field}
                                placeholder={savedKeyAvailable ? 'Leave blank to test the saved key' : 'Enter a new key'}
                                onChange={event => { setEntered(!!event.target.value.trim()); setResult(null); setError(''); }} />
                        </label>
                        <div className="flex flex-wrap items-center gap-3 md:col-span-2">
                            <button type="submit" className={button} disabled={!url.trim() || (!entered && !savedKeyAvailable)}>
                                {busy === 'test' && <Loader2 className="h-4 w-4 animate-spin" />}Test connection
                            </button>
                            <button type="button" className={button + ' bg-black text-white'} disabled={!url.trim() || !entered}
                                onClick={event => { if (event.currentTarget.form?.reportValidity()) void submit('save'); }}>
                                {busy === 'save' && <Loader2 className="h-4 w-4 animate-spin" />}Save connection
                            </button>
                            {connection.updatedAt && <span className="text-xs text-gray-600">Last saved {new Date(connection.updatedAt).toLocaleString()}</span>}
                        </div>
                    </fieldset>
                </form>
                <div role="status" aria-live="polite">
                    {health && <div className="mt-4 border border-gray-300 bg-gray-50 p-3 text-sm">
                        <p className="font-bold">{result?.action === 'save' ? 'Connection saved' : 'Test complete'} · Studio {health.version} · {health.online ? 'Online' : 'Offline'}</p>
                        <p>Scripts {health.scriptReady ? 'ready' : 'unavailable'} · Video {health.videoReady ? 'ready' : 'unavailable'} · {health.actions} API actions</p>
                    </div>}
                </div>
                <div className="mt-4 border-t border-gray-200 pt-3 text-sm text-gray-700">
                    <strong>Automation setup</strong> · Worker {connection.workerConfigured ? 'configured' : 'setup required'} · {connection.pages} {connection.pages === 1 ? 'Page' : 'Pages'}
                    <p className="mt-1">{connection.stages.length ? 'Configured stages · ' + connection.stages.join(', ') : 'No automation stages enabled.'}</p>
                </div>
            </> : <button type="button" className={button} onClick={() => setReload(n => n + 1)}>Reload connection</button>}
            {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
        </section>
    );
}
