import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { packCompletedEvents, sha256 } from '../src/lib/veo-event-archive-codec.mjs';
import { readLaptopArchive, laptopArchivePath, validateLaptopArchiveEndpoint } from '../src/lib/veo-laptop-archive-client.mjs';
import { openLaptopArchiveStore, encodeArchiveEnvelope, decodeArchiveEnvelope, MAX_ENVELOPE_BYTES } from './lib/laptop-event-archive-store.mjs';
import { createLaptopArchiveServer } from './lib/laptop-event-archive-server.mjs';

const tenant = '00000000-0000-4000-8000-000000000001', page = '00000000-0000-4000-8000-000000000002';
async function archive(text = 'Original customer text — 日本語 😊', extra = {}) {
    const line = JSON.stringify({ event_key: randomUUID(), page_id: page, status: 'done', occurred_at: '2026-01-01T00:00:00.123456Z',
        attempts: 3, payload: { entry: [{ messaging: [{ message: { text, attachments: [{ type: 'image', payload: { url: 'https://example.test/proof' } }] } }] }], ...extra } });
    const chunk = (await packCompletedEvents([line], new Map([[page, tenant]]), { gzipLevel: 3 })).chunks[0];
    const manifest = { ...chunk.manifest, state: 'committed', raw_sha256: chunk.manifest.sha256, compressed_sha256: sha256(chunk.compressed) };
    return { manifest, bytes: chunk.compressed, line, envelope: await encodeArchiveEnvelope(manifest, chunk.compressed) };
}
async function fixture(t, options) {
    const base = await fs.realpath(os.tmpdir()), directory = await fs.mkdtemp(path.join(base, 'veo-laptop-archive-test-'));
    t.after(async () => {
        const target = path.resolve(directory);
        assert(path.dirname(target) === base && path.basename(target).startsWith('veo-laptop-archive-test-'));
        await fs.rm(target, { recursive: true, force: true });
    });
    return { directory, store: await openLaptopArchiveStore(path.join(directory, 'objects'), options) };
}
async function server(t, store) {
    const readToken = randomBytes(32).toString('base64url'), writeToken = randomBytes(32).toString('base64url');
    const server = createLaptopArchiveServer(store, { readToken, writeToken });
    await new Promise((resolve, reject) => { server.once('error', reject);server.listen(0, '127.0.0.1', resolve); });
    t.after(() => new Promise(resolve => { server.close(resolve);server.closeAllConnections(); }));
    const origin = 'http://127.0.0.1:' + server.address().port;
    return { server, origin, readToken, writeToken,
        env: { VEO_LAPTOP_ARCHIVE_ENABLED: 'true', VEO_LAPTOP_ARCHIVE_URL: origin, VEO_LAPTOP_ARCHIVE_READ_TOKEN: readToken } };
}
const upload = (service, item, token = service.writeToken) => fetch(service.origin + laptopArchivePath(item.manifest),
    { method: 'PUT', headers: { Authorization: 'Bearer ' + token }, body: item.envelope });

test('stores and restores exact original bytes, including full payloads and metadata, across reopening', async t => {
    const { directory, store } = await fixture(t), item = await archive();
    assert.equal((await store.put(item.envelope)).created, true);
    const reopened = await openLaptopArchiveStore(path.join(directory, 'objects'));
    const found = await reopened.get(item.manifest, item.manifest.compressed_sha256);
    assert.equal(found.records[0], item.line);assert(found.bytes.equals(item.bytes));
    assert.equal((await reopened.verify()).rows, 1);
    assert.equal(await reopened.get({ ...item.manifest, page_id: tenant }, item.manifest.compressed_sha256), null);
});
test('idempotent copies keep the file immutable and reject a conflicting payload, even with concurrent writers', async t => {
    const { store } = await fixture(t), a = await archive('first'), b = await archive('different');
    b.manifest.id = a.manifest.id;b.envelope = await encodeArchiveEnvelope(b.manifest, b.bytes);
    const results = await Promise.allSettled([store.put(a.envelope), store.put(b.envelope)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
    assert.equal((await store.put(a.envelope)).created, false);
    assert.equal((await store.get(a.manifest, a.manifest.compressed_sha256)).records[0], a.line);
    assert.equal((await store.verify()).files, 1);
});
test('rejects corrupt, oversized, uncommitted and incorrectly scoped archives before publishing files', async t => {
    const { store } = await fixture(t), item = await archive();
    await assert.rejects(encodeArchiveEnvelope({ ...item.manifest, state: 'staged' }, item.bytes));
    await assert.rejects(encodeArchiveEnvelope({ ...item.manifest, tenant_id: '../../escape' }, item.bytes));
    await assert.rejects(encodeArchiveEnvelope({ ...item.manifest, page_id: tenant }, item.bytes));
    const corrupt = Buffer.from(item.envelope);corrupt[corrupt.length - 1] ^= 1;
    await assert.rejects(store.put(corrupt));
    await assert.rejects(store.put(Buffer.alloc(MAX_ENVELOPE_BYTES + 1)));
    assert.equal((await store.verify()).files, 0);
});
test('detects changed local contents on reads without replacing the damaged original', async t => {
    const { store } = await fixture(t), item = await archive();await store.put(item.envelope);
    const file = path.join(store.root, (await fs.readdir(store.root))[0]), bytes = await fs.readFile(file);
    bytes[bytes.length - 1] ^= 1;await fs.writeFile(file, bytes);
    await assert.rejects(store.get(item.manifest, item.manifest.compressed_sha256));
    await assert.rejects(store.put(item.envelope));
    assert((await fs.readFile(file)).equals(bytes));
});
test('does not accept a junction/symlink as the archive root', async t => {
    const { directory, store } = await fixture(t), link = path.join(directory, 'link');
    try { await fs.symlink(store.root, link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) { if (error.code === 'EPERM') { t.skip('Filesystem does not allow test symlinks');return; }throw error; }
    await assert.rejects(openLaptopArchiveStore(link), /symbolic link/);
});
test('quota admission retains existing archives and leaves no partial file', async t => {
    const { store } = await fixture(t, { maxBytes: MAX_ENVELOPE_BYTES });
    const a = await archive(randomBytes(180000).toString('base64')), b = await archive(randomBytes(180000).toString('base64'));
    assert(a.envelope.length + b.envelope.length > MAX_ENVELOPE_BYTES);
    await store.put(a.envelope);await assert.rejects(store.put(b.envelope), { status: 507 });
    assert.equal((await store.verify()).files, 1);
    assert(!(await fs.readdir(store.root)).some(name => name.startsWith('.upload-')));
});
test('HTTP upload and backend fetch preserve bytes, enforce separate tokens, and expose no public listing', async t => {
    const { store } = await fixture(t), service = await server(t, store), item = await archive();
    assert.equal((await fetch(service.origin + '/healthz')).status, 401);
    assert.equal((await upload(service, item, service.readToken)).status, 403);
    assert.equal((await upload(service, item)).status, 201);
    assert.equal((await upload(service, item)).status, 200);
    const found = await readLaptopArchive(item.manifest, { env: service.env });assert(found.equals(item.bytes));
    assert.equal((await fetch(service.origin + laptopArchivePath(item.manifest), { headers: {
        Authorization: 'Bearer ' + service.writeToken, 'X-VEO-Archive-SHA256': item.manifest.compressed_sha256 } })).status, 403);
    assert.equal((await fetch(service.origin + '/v1/archives', { headers: { Authorization: 'Bearer ' + service.readToken } })).status, 404);
    assert.equal((await fetch(service.origin + '/healthz', { headers: { Authorization: 'Bearer ' + service.readToken, Origin: 'https://untrusted.test' } })).status, 403);
    assert.equal(await readLaptopArchive({ ...item.manifest, id: randomUUID() }, { env: service.env }), null);
    assert.equal(await readLaptopArchive({ ...item.manifest, compressed_sha256: '0'.repeat(64) }, { env: service.env }), null);
});
test('HTTP refuses identity mismatches, deletion, malformed paths and oversized declared uploads', async t => {
    const { store } = await fixture(t), service = await server(t, store), item = await archive();
    const headers = { Authorization: 'Bearer ' + service.writeToken };
    const url = service.origin + laptopArchivePath({ ...item.manifest, id: randomUUID() });
    assert.equal((await fetch(url, { method: 'PUT', headers, body: item.envelope })).status, 400);
    assert.equal((await fetch(url, { method: 'DELETE', headers })).status, 405);
    assert.equal((await fetch(service.origin + '/v1/archives/%2e%2e/secret', { headers })).status, 404);
    const oversized = await new Promise((resolve, reject) => {
        const req = http.request(url, { method: 'PUT', headers: { ...headers, 'Content-Length': String(MAX_ENVELOPE_BYTES + 1) } }, res => {
            res.resume();res.on('end', () => { resolve(res.statusCode);req.destroy(); });
        });req.on('error', reject);req.end();
    });
    assert.equal(oversized, 413);assert.equal((await store.verify()).files, 0);
});
test('limits concurrent reads without creating a waiting request queue', async t => {
    const item = await archive();let release;
    const pending = new Promise(resolve => { release = resolve; });
    const service = await server(t, { get: async () => { await pending;return { bytes: item.bytes }; } });
    const headers = { Authorization: 'Bearer ' + service.readToken, 'X-VEO-Archive-SHA256': item.manifest.compressed_sha256 };
    let started = 0, admitted;
    const both = new Promise(resolve => { admitted = resolve; });
    service.server.on('request', () => { if (++started === 2) admitted(); });
    const url = service.origin + laptopArchivePath(item.manifest), a = fetch(url, { headers }), b = fetch(url, { headers });
    await both;
    const busy = await fetch(url, { headers });assert.equal(busy.status, 503);assert.equal(busy.headers.get('retry-after'), '5');
    release();for (const response of await Promise.all([a, b])) { assert.equal(response.status, 200);await response.arrayBuffer(); }
});
test('disabled laptop reads perform no network call and invalid origins fail before credentials leave the server', async () => {
    let calls = 0;const fetchImpl = async () => { calls++;throw Error('Unexpected network'); };
    const item = await archive();
    assert.equal(await readLaptopArchive(item.manifest, { env: {}, fetchImpl }), null);assert.equal(calls, 0);
    for (const url of ['http://192.168.1.2:8789', 'https://user:secret@example.test', 'https://example.test/path', 'https://example.test/?token=x']) {
        assert.throws(() => validateLaptopArchiveEndpoint(url));
    }
    assert.equal(validateLaptopArchiveEndpoint('http://127.0.0.1:8789'), 'http://127.0.0.1:8789');
    assert.equal(validateLaptopArchiveEndpoint('https://archives.example.test'), 'https://archives.example.test');
});
test('backend reader rejects wrong checksums, oversized responses and redirects', async t => {
    const item = await archive(), env = { VEO_LAPTOP_ARCHIVE_ENABLED: 'true', VEO_LAPTOP_ARCHIVE_URL: 'https://archives.example.test', VEO_LAPTOP_ARCHIVE_READ_TOKEN: randomBytes(32).toString('base64url') };
    for (const response of [new Response(Buffer.alloc(item.bytes.length)), new Response(Buffer.alloc(item.bytes.length + 1)),
        new Response(null, { status: 302, headers: { location: 'https://untrusted.test' } })]) {
        await assert.rejects(readLaptopArchive(item.manifest, { env, fetchImpl: async (_url, init) => { assert.equal(init.redirect, 'error');return response; } }));
    }
    const { store } = await fixture(t), service = await server(t, store);await store.put(item.envelope);
    const controller = new AbortController();controller.abort();
    await assert.rejects(readLaptopArchive(item.manifest, { env: service.env, signal: controller.signal }), { name: 'AbortError' });
    assert.equal((await decodeArchiveEnvelope(item.envelope)).records[0], item.line);
});
test('backend reader times out an unresponsive laptop rather than waiting indefinitely', { timeout: 7000 }, async t => {
    const item = await archive();let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const service = await server(t, { get: async () => { await pending;return { bytes: item.bytes }; } });
    try { await assert.rejects(readLaptopArchive(item.manifest, { env: service.env }), { name: 'TimeoutError' }); }
    finally { finish(); }
});
