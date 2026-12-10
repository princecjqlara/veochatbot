export type BrowserArchivePacket = {id: string; bytes: ArrayBuffer};

function openArchive(actor: string): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('veo-head-archives-v1:' + actor, 1);
        request.onupgradeneeded = () => {
            request.result.createObjectStore('archives');
            request.result.createObjectStore('state');
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
}

export async function saveBrowserArchive(actor: string, packet: BrowserArchivePacket) {
    const db = await openArchive(actor);
    try {
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(['archives', 'state'], 'readwrite', { durability: 'strict' });
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error || Error('Archive write aborted'));
            tx.objectStore('archives').put(packet.bytes, packet.id);
            tx.objectStore('state').put(packet.id, 'pending');
        });
    } finally { db.close(); }
}

// Reopen the database and read the completed transaction before acknowledging.
export async function pendingBrowserArchive(actor: string): Promise<BrowserArchivePacket | undefined> {
    const db = await openArchive(actor);
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(['archives', 'state']);
            let packet: BrowserArchivePacket | undefined;
            tx.oncomplete = () => resolve(packet);
            tx.onabort = () => reject(tx.error);
            const pending = tx.objectStore('state').get('pending');
            pending.onsuccess = () => {
                if (!pending.result) return;
                const id = pending.result;
                const read = tx.objectStore('archives').get(id);
                read.onsuccess = () => { if (read.result instanceof ArrayBuffer) packet = {id, bytes: read.result}; };
            };
        });
    } finally { db.close(); }
}

export async function acknowledgeBrowserArchive(actor: string, id: string) {
    const db = await openArchive(actor);
    try {
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction('state', 'readwrite'), store = tx.objectStore('state');
            const pending = store.get('pending');
            pending.onsuccess = () => { if (pending.result === id) store.delete('pending'); };
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
        });
    } finally { db.close(); }
}

export async function readCalendarPackets(actor: string, visit: (packet: BrowserArchivePacket) => Promise<void>) {
    const db = await openArchive(actor + ':calendar');
    try {
        const keys: IDBValidKey[] = await new Promise((resolve,reject) => {
            const req = db.transaction('archives').objectStore('archives').getAllKeys();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        for (const key of keys) {
            const bytes: ArrayBuffer = await new Promise((resolve,reject) => {
                const req = db.transaction('archives').objectStore('archives').get(key);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            });
            await visit({id:String(key),bytes});
        }
        return keys.length;
    } finally { db.close(); }
}
