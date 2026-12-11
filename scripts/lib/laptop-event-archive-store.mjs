import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MAX_CHUNK_BYTES, MAX_CHUNK_ROWS, restoreArchive, sha256 } from '../../src/lib/veo-event-archive-codec.mjs';
import { laptopArchivePath } from '../../src/lib/veo-laptop-archive-client.mjs';

export const MAX_ENVELOPE_BYTES = MAX_CHUNK_BYTES + 4096;
const problem = (status, message) => Object.assign(Error(message), { status });
export function archiveManifest(value) {
    assert(value && value.state === 'committed', 'Only already committed event archives may be copied');
    laptopArchivePath(value);
    assert(value.codec === 1 && Number.isInteger(value.row_count) && value.row_count > 0 && value.row_count <= MAX_CHUNK_ROWS);
    for (const key of ['raw_bytes', 'compressed_bytes']) assert(Number.isInteger(value[key]) && value[key] > 0 && value[key] <= MAX_CHUNK_BYTES);
    for (const key of ['raw_sha256', 'compressed_sha256']) assert(/^[a-f0-9]{64}$/.test(value[key]));
    // The service does not need a database token, source event keys or storage URLs.
    return Object.fromEntries(['id', 'tenant_id', 'page_id', 'state', 'codec', 'row_count', 'raw_bytes',
        'compressed_bytes', 'raw_sha256', 'compressed_sha256'].map(key => [key, value[key]]));
}
export async function encodeArchiveEnvelope(manifest, input) {
    const m = archiveManifest(manifest), bytes = Buffer.from(input);
    assert(bytes.length === m.compressed_bytes && sha256(bytes) === m.compressed_sha256, 'Compressed archive differs');
    await restoreArchive(bytes, { ...m, sha256: m.raw_sha256 });
    return Buffer.concat([Buffer.from(JSON.stringify(m) + '\n'), bytes]);
}
export async function decodeArchiveEnvelope(input) {
    const envelope = Buffer.from(input);
    assert(envelope.length > 0 && envelope.length <= MAX_ENVELOPE_BYTES, 'Archive envelope exceeds its bound');
    const end = envelope.indexOf(10);
    assert(end > 0 && end < 4096, 'Invalid archive envelope header');
    const manifest = archiveManifest(JSON.parse(envelope.subarray(0, end).toString('utf8')));
    const bytes = envelope.subarray(end + 1);
    assert(bytes.length === manifest.compressed_bytes && sha256(bytes) === manifest.compressed_sha256, 'Stored archive checksum differs');
    const restored = await restoreArchive(bytes, { ...manifest, sha256: manifest.raw_sha256 });
    return { manifest, bytes, records: restored.records };
}

/** Immutable file store. It cannot retire SQL rows or delete cloud copies. */
export async function openLaptopArchiveStore(directory, { maxBytes = 10 * 1024 ** 3 } = {}) {
    assert(path.isAbsolute(directory) && Number.isSafeInteger(maxBytes) && maxBytes >= MAX_ENVELOPE_BYTES, 'An absolute store directory and bounded quota are required');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    assert(!(await fs.lstat(directory)).isSymbolicLink(), 'Archive root must not be a symbolic link');
    const root = await fs.realpath(directory);
    const filename = m => [m.tenant_id, m.page_id, m.id].join('_') + '.veo';
    async function boundedRead(file) {
        assert(await fs.realpath(root) === root, 'Archive root changed');
        const location = path.join(root, file);
        const stat = await fs.lstat(location, { bigint: true });
        assert(stat.isFile() && !stat.isSymbolicLink() && stat.size <= BigInt(MAX_ENVELOPE_BYTES) && await fs.realpath(location) === location,
            'Archive entry is not a bounded regular file');
        const handle = await fs.open(location, 'r');
        try {
            const opened = await handle.stat({ bigint: true });
            // Windows lstat reports device zero while fstat reports the volume
            // ID. Its full 64-bit file ID and mtime still identify this file.
            assert(opened.isFile() && opened.size === stat.size && opened.ino === stat.ino && opened.mtimeNs === stat.mtimeNs
                && (opened.dev === stat.dev || (process.platform === 'win32' && stat.dev === 0n)), 'Archive entry changed during read');
            const bytes = Buffer.alloc(Number(opened.size) + 1);
            let size = 0;
            while (size < bytes.length) {
                const read = await handle.read(bytes, size, bytes.length - size, size);
                if (!read.bytesRead) break;
                size += read.bytesRead;
            }
            assert(BigInt(size) === stat.size, 'Archive entry changed size');
            return bytes.subarray(0, size);
        } finally { await handle.close(); }
    }
    async function entries() {
        assert(await fs.realpath(root) === root, 'Archive root changed');
        return (await fs.readdir(root)).filter(file => /^[a-f0-9-]{36}_[a-f0-9-]{36}_[a-f0-9-]{36}\.veo$/.test(file)).sort();
    }
    async function usage() {
        let bytes = 0;
        for (const file of await entries()) {
            const stat = await fs.lstat(path.join(root, file));
            assert(stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_ENVELOPE_BYTES, 'Invalid archive store entry');
            bytes += stat.size;
        }
        return bytes;
    }
    let writeTail = Promise.resolve();
    return {
        root,
        async get(identity, expectedHash) {
            laptopArchivePath(identity);assert(/^[a-f0-9]{64}$/.test(expectedHash), 'Expected checksum required');
            let stored;
            try { stored = await boundedRead(filename(identity)); }
            catch (error) { if (error.code === 'ENOENT') return null;throw error; }
            const decoded = await decodeArchiveEnvelope(stored);
            assert(laptopArchivePath(decoded.manifest) === laptopArchivePath(identity), 'Stored identity differs');
            if (decoded.manifest.compressed_sha256 !== expectedHash) return null;
            return decoded;
        },
        async put(envelope) {
            // Serialize quota admission even when two clients upload concurrently.
            const before = writeTail;let finished;
            writeTail = new Promise(resolve => { finished = resolve; });
            await before;
            let temporary;
            try {
                const decoded = await decodeArchiveEnvelope(envelope), file = filename(decoded.manifest);
                const canonical = await encodeArchiveEnvelope(decoded.manifest, decoded.bytes);
                try {
                    const prior = await boundedRead(file);
                    if (!prior.equals(canonical)) throw problem(409, 'Immutable archive already differs');
                    return { created: false, manifest: decoded.manifest };
                } catch (error) { if (error.code !== 'ENOENT') throw error; }
                const used = await usage();
                if (used + canonical.length > maxBytes) throw problem(507, 'Archive store quota reached');
                const disk = await fs.statfs(root);
                if (disk.bavail * disk.bsize - canonical.length < 128 * 1024 ** 2) throw problem(507, 'Archive disk headroom required');
                temporary = path.join(root, '.upload-' + randomUUID());
                const handle = await fs.open(temporary, 'wx', 0o600);
                try { await handle.writeFile(canonical);await handle.sync(); } finally { await handle.close(); }
                // Hard-link publication is atomic and fails if a name exists.
                // The final entry never exposes a half-written file or overwrites.
                try { await fs.link(temporary, path.join(root, file)); }
                catch (error) { if (error.code === 'EEXIST') throw problem(409, 'Immutable archive already exists');throw error; }
                const readback = await boundedRead(file);
                assert(readback.equals(canonical), 'Local archive readback differs');
                return { created: true, manifest: decoded.manifest };
            } finally { if (temporary) await fs.unlink(temporary).catch(() => {});finished(); }
        },
        async verify() {
            const report = { files: 0, rows: 0, raw_bytes: 0, compressed_bytes: 0, stored_bytes: 0 };
            for (const file of await entries()) {
                const envelope = await boundedRead(file), decoded = await decodeArchiveEnvelope(envelope);
                assert(filename(decoded.manifest) === file, 'Stored filename differs from manifest');
                report.files++;report.rows += decoded.manifest.row_count;report.raw_bytes += decoded.manifest.raw_bytes;
                report.compressed_bytes += decoded.bytes.length;report.stored_bytes += envelope.length;
            }
            return report;
        },
    };
}
