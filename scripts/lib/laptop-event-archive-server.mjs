import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { MAX_ENVELOPE_BYTES, decodeArchiveEnvelope } from './laptop-event-archive-store.mjs';
import { laptopArchivePath } from '../../src/lib/veo-laptop-archive-client.mjs';

const digest = value => createHash('sha256').update(value).digest();
export function createLaptopArchiveServer(store, { readToken, writeToken, maxConcurrent = 2 }) {
    assert(/^[A-Za-z0-9_-]{43,128}$/.test(readToken) && /^[A-Za-z0-9_-]{43,128}$/.test(writeToken) && readToken !== writeToken,
        'Separate strong read and write tokens required');
    assert(Number.isInteger(maxConcurrent) && maxConcurrent >= 1 && maxConcurrent <= 4);
    const readHash = digest('Bearer ' + readToken), writeHash = digest('Bearer ' + writeToken);
    let active = 0;
    const reply = (res, status, body) => {
        if (res.destroyed) return;
        const bytes = Buffer.from(JSON.stringify(body));
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': bytes.length });res.end(bytes);
    };
    const server = http.createServer({ maxHeaderSize: 8192 }, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');res.setHeader('X-Content-Type-Options', 'nosniff');
        const supplied = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
        const hash = digest(supplied), canRead = timingSafeEqual(hash, readHash), canWrite = timingSafeEqual(hash, writeHash);
        // No CORS, browser sessions, query-string credentials or public listing.
        if (!canRead && !canWrite) return reply(res, 401, { error: 'Unauthorized' });
        if (req.headers.origin) return reply(res, 403, { error: 'Server access required' });
        if (req.url === '/healthz' && req.method === 'GET') return reply(res, 200, { ok: true, mode: 'immutable-event-archives' });
        const match = /^\/v1\/archives\/([a-f0-9-]{36})\/([a-f0-9-]{36})\/([a-f0-9-]{36})$/.exec(req.url || '');
        if (!match) return reply(res, 404, { error: 'Not found' });
        if (!['GET', 'PUT'].includes(req.method)) return reply(res, 405, { error: 'Method not allowed' });
        if (req.method === 'PUT' && !canWrite) return reply(res, 403, { error: 'Write access required' });
        if (req.method === 'GET' && !canRead) return reply(res, 403, { error: 'Read access required' });
        if (active >= maxConcurrent) { res.setHeader('Retry-After', '5');return reply(res, 503, { error: 'Archive service busy' }); }
        active++;
        try {
            const identity = { tenant_id: match[1], page_id: match[2], id: match[3] };
            laptopArchivePath(identity);
            if (req.method === 'GET') {
                const checksum = req.headers['x-veo-archive-sha256'];
                if (typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum)) return reply(res, 400, { error: 'Expected checksum required' });
                const archive = await store.get(identity, checksum);
                if (!archive) return reply(res, 404, { error: 'Archive not found' });
                res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': archive.bytes.length });
                res.end(archive.bytes);
            } else {
                const size = req.headers['content-length'];
                if (!/^[1-9][0-9]*$/.test(size || '') || Number(size) > MAX_ENVELOPE_BYTES || req.headers['content-encoding']) {
                    return reply(res, 413, { error: 'A bounded unencoded upload is required' });
                }
                const chunks = [];let received = 0;
                for await (const chunk of req) {
                    received += chunk.length;
                    if (received > Number(size) || received > MAX_ENVELOPE_BYTES) { reply(res, 413, { error: 'Upload too large' });req.destroy();return; }
                    chunks.push(chunk);
                }
                if (received !== Number(size)) return reply(res, 400, { error: 'Upload incomplete' });
                const envelope = Buffer.concat(chunks);
                const { manifest } = await decodeArchiveEnvelope(envelope);
                if (laptopArchivePath(manifest) !== req.url) return reply(res, 400, { error: 'Upload identity differs' });
                const saved = await store.put(envelope);
                reply(res, saved.created ? 201 : 200, { ok: true, created: saved.created, sha256: manifest.compressed_sha256 });
            }
        } catch (error) {
            const status = error.status || (error.code === 'ERR_ASSERTION' || error instanceof SyntaxError ? 400 : 503);
            reply(res, status, { error: status === 409 ? 'Immutable archive conflict' : 'Archive operation unavailable' });
        } finally { active--; }
    });
    server.headersTimeout = 5000;server.requestTimeout = 10000;server.timeout = 10000;
    server.keepAliveTimeout = 1000;server.maxConnections = 16;server.maxRequestsPerSocket = 100;
    return server;
}
