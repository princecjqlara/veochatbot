import assert from 'node:assert/strict';
import { MAX_CHUNK_BYTES, sha256 } from './veo-event-archive-codec.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function laptopArchivePath(manifest) {
    for (const key of ['tenant_id', 'page_id', 'id']) assert(uuid.test(manifest[key]), 'Invalid laptop archive identity');
    return '/v1/archives/' + [manifest.tenant_id, manifest.page_id, manifest.id].join('/');
}
export function validateLaptopArchiveEndpoint(value) {
    const url = new URL(value);
    assert(!url.username && !url.password && !url.search && !url.hash && url.pathname === '/', 'Use an archive service origin without credentials, query or path');
    assert(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)),
        'Laptop archive service requires HTTPS, except for numeric loopback');
    return url.origin;
}

/** Optional server-only transport. No access token or laptop URL reaches a browser.
 * @param {any} manifest
 * @param {{ signal?: AbortSignal, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch }} [options]
 */
export async function readLaptopArchive(manifest, { signal, env = process.env, fetchImpl = globalThis.fetch } = {}) {
    if (env.VEO_LAPTOP_ARCHIVE_ENABLED !== 'true') return null;
    const origin = validateLaptopArchiveEndpoint(env.VEO_LAPTOP_ARCHIVE_URL);
    const token = env.VEO_LAPTOP_ARCHIVE_READ_TOKEN;
    assert(typeof token === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(token), 'A strong server-only laptop read token is required');
    assert(Number.isInteger(manifest.compressed_bytes) && manifest.compressed_bytes > 0 && manifest.compressed_bytes <= MAX_CHUNK_BYTES
        && /^[a-f0-9]{64}$/.test(manifest.compressed_sha256), 'Invalid expected archive size/checksum');
    const timeout = AbortSignal.timeout(3000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(origin + laptopArchivePath(manifest), { method: 'GET', redirect: 'error', cache: 'no-store',
        headers: { Authorization: 'Bearer ' + token, 'X-VEO-Archive-SHA256': manifest.compressed_sha256 }, signal: requestSignal });
    try {
        if (response.status === 404) return null;
        assert(response.ok && response.status === 200, 'Laptop archive unavailable');
        const length = response.headers.get('content-length');
        assert(length === null || length === String(manifest.compressed_bytes), 'Laptop archive response size differs');
        assert(response.body, 'Laptop archive response has no body');
        const reader = response.body.getReader(), chunks = [];
        let size = 0;
        try {
            while (true) {
                requestSignal.throwIfAborted();
                const part = await reader.read();
                if (part.done) break;
                size += part.value.byteLength;
                assert(size <= manifest.compressed_bytes, 'Laptop archive response exceeds its bound');
                chunks.push(part.value);
            }
        } finally { await reader.cancel().catch(() => {}); }
        requestSignal.throwIfAborted();
        const bytes = Buffer.concat(chunks);
        assert(bytes.length === manifest.compressed_bytes && sha256(bytes) === manifest.compressed_sha256, 'Laptop archive checksum differs');
        return bytes;
    } finally { if (!response.body?.locked) await response.body?.cancel().catch(() => {}); }
}
