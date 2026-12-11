// Portable local archive service. No database credentials or cloud mutation.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { openLaptopArchiveStore, encodeArchiveEnvelope } from './lib/laptop-event-archive-store.mjs';
import { createLaptopArchiveServer } from './lib/laptop-event-archive-server.mjs';

const mode = process.argv[2];
assert(['init', 'import', 'verify', 'serve'].includes(mode), 'Use init, import, verify or serve --root ABSOLUTE_DIRECTORY');
const { values } = parseArgs({ args: process.argv.slice(3), strict: true, allowPositionals: false,
    options: { root: { type: 'string' }, source: { type: 'string' }, port: { type: 'string' }, limit: { type: 'string', default: '128' } } });
assert(values.root && path.isAbsolute(values.root), 'Choose an absolute local archive directory');
const root = path.resolve(values.root), configFile = path.join(root, 'archive-service.private.json');
const readJson = async file => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
if (mode === 'init') {
    const port = Number(values.port || 8789);assert(Number.isInteger(port) && port >= 1024 && port <= 65535);
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    assert(!(await fs.lstat(root)).isSymbolicLink(), 'Use a normal local directory');
    const config = { version: 1, project: 'mjuluaqrvbnycisnarzi', port, maxBytes: 10 * 1024 ** 3,
        readToken: randomBytes(32).toString('base64url'), writeToken: randomBytes(32).toString('base64url') };
    await fs.writeFile(configFile, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.writeFile(path.join(root, 'backend-reader.env.local'),
        '# Server only. Change URL to the persistent HTTPS origin when hosted elsewhere.\n'
        + 'VEO_LAPTOP_ARCHIVE_ENABLED=false\nVEO_LAPTOP_ARCHIVE_URL=http://127.0.0.1:' + port
        + '\nVEO_LAPTOP_ARCHIVE_READ_TOKEN=' + config.readToken + '\n', { flag: 'wx', mode: 0o600 });
    await openLaptopArchiveStore(path.join(root, 'objects'), { maxBytes: config.maxBytes });
    console.log(JSON.stringify({ initialized: true, root, config: configFile, secretsPrinted: false, appEnabled: false }));
} else {
    const config = await readJson(configFile);
    assert(config.version === 1 && config.project === 'mjuluaqrvbnycisnarzi', 'Archive configuration project/version differs');
    assert(Number.isInteger(config.port) && config.port >= 1024 && config.port <= 65535);
    const store = await openLaptopArchiveStore(path.join(root, 'objects'), { maxBytes: config.maxBytes });
    if (mode === 'serve') {
        const server = createLaptopArchiveServer(store, config);
        server.on('error', error => { console.error(JSON.stringify({ error: 'Archive listener unavailable', code: error.code }));process.exitCode = 1; });
        server.listen(config.port, '127.0.0.1', () => console.log(JSON.stringify({ ready: true, origin: 'http://127.0.0.1:' + config.port,
            mode: 'authenticated-immutable-event-archives', publicListener: false })));
        for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { server.close();server.closeAllConnections(); });
    } else if (mode === 'verify') {
        console.log(JSON.stringify({ passed: true, project: config.project, verified: await store.verify(), cloudChanges: 0 }));
    } else {
        assert(values.source && path.isAbsolute(values.source), 'Choose an absolute verified backup directory');
        const limit = Number(values.limit);assert(Number.isInteger(limit) && limit > 0 && limit <= 512, 'Import limit must be 1..512');
        const source = await fs.realpath(values.source), manifest = await readJson(path.join(source, 'manifest.json'));
        assert(manifest.project === config.project && manifest.complete === true && Array.isArray(manifest.archives), 'A complete matching backup manifest is required');
        let checked = 0, copied = 0, skipped = 0;
        for (const m of manifest.archives) {
            assert(/^[a-f0-9-]{36}$/.test(m.id), 'Invalid backup identity');
            const prior = await store.get(m, m.compressed_sha256);
            if (prior) { skipped++;continue; }
            if (copied >= limit) break;
            const file = path.join(source, m.id + '.gz'), stat = await fs.lstat(file);
            assert(stat.isFile() && !stat.isSymbolicLink() && stat.size === m.compressed_bytes && stat.size <= 262144, 'Invalid bounded backup file');
            const envelope = await encodeArchiveEnvelope(m, await fs.readFile(file));
            const result = await store.put(envelope);checked++;if (result.created) copied++;
            assert(await store.get(m, m.compressed_sha256), 'Imported archive readback unavailable');
        }
        console.log(JSON.stringify({ passed: true, project: config.project, checked, copied, skipped,
            complete: copied + skipped === manifest.archives.length, verified: await store.verify(), cloudChanges: 0, databaseChanges: 0 }));
    }
}
