// Copy-only real archive pilot. Bound to numeric loopback, no public listener,
// no event dispatch, SQL mutation, cloud deletion or application env changes.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { sha256 } from '../src/lib/veo-event-archive-codec.mjs';
import { readLaptopArchive } from '../src/lib/veo-laptop-archive-client.mjs';
import { readEventArchiveRecord } from '../src/lib/veo-event-archive-worker.mjs';
import { openLaptopArchiveStore } from './lib/laptop-event-archive-store.mjs';
import { createLaptopArchiveServer } from './lib/laptop-event-archive-server.mjs';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';
assert(process.argv[2] === 'run', 'Use node scripts/pilot-laptop-event-archives.mjs run after importing the local pilot');
const directory = '.vercel/laptop-archive-pilot', root = path.resolve(directory, 'store');
const config = JSON.parse(await fs.readFile(path.join(root, 'archive-service.private.json'), 'utf8'));
const saved = JSON.parse(await fs.readFile('.vercel/event-archive-backups/manifest.json', 'utf8'));
assert(saved.complete && saved.project === config.project);
const store = await openLaptopArchiveStore(path.join(root, 'objects'), { maxBytes: config.maxBytes });
const server = createLaptopArchiveServer(store, config);
const report = { at: new Date().toISOString(), project: config.project, copiedOnly: true, publicListener: false,
    databaseMutations: 0, cloudDeletions: 0, applicationEnvChanges: 0, customerMessagesSent: 0,
    archiveFetchChecks: 0, ownerReaderChecks: 0 };
let db;
try {
    report.verified = await store.verify();
    assert.equal(report.verified.files, saved.archives.length);
    await new Promise((resolve, reject) => { server.once('error', reject);server.listen(0, '127.0.0.1', resolve); });
    const env = { VEO_LAPTOP_ARCHIVE_ENABLED: 'true', VEO_LAPTOP_ARCHIVE_URL: 'http://127.0.0.1:' + server.address().port,
        VEO_LAPTOP_ARCHIVE_READ_TOKEN: config.readToken };
    const canaries = [];
    const started = performance.now();
    for (const manifest of saved.archives) {
        const bytes = await readLaptopArchive(manifest, { env });
        assert(bytes && sha256(bytes) === manifest.compressed_sha256, 'HTTP reader did not reproduce the original gzip bytes');
        assert(bytes.equals(await fs.readFile('.vercel/event-archive-backups/' + manifest.id + '.gz')));
        report.archiveFetchChecks++;
        if (canaries.length < 2 && !canaries.some(c => c.manifest.page_id === manifest.page_id)) {
            const restored = await store.get(manifest, manifest.compressed_sha256);
            canaries.push({ manifest, line: restored.records[0] });
        }
    }
    report.fetchElapsedMs = Math.round(performance.now() - started);
    const appEnv = parseEnv(await fs.readFile('.env.local', 'utf8')), target = assertProjectCredentials(appEnv, config.project);
    db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
        application_name: 'veo-laptop-archive-pilot-readonly', connectionTimeoutMillis: 8000, query_timeout: 4000 });
    db.on('error', () => {});await db.connect();await db.query("SET default_transaction_read_only=on;SET statement_timeout='3s';SET lock_timeout='250ms'");
    const adapter = {
        async rpc(name, args) {
            assert.equal(name, 'veo_event_archive_record');
            try { return { data: (await db.query('SELECT public.veo_event_archive_record($1,$2,$3) value', [args.p_actor, args.p_page, args.p_key])).rows[0].value }; }
            catch (error) { return { error: { code: error.code }, status: 503 }; }
        },
        storage: { from() { throw Error('Pilot must use the local copy without cloud downloads'); } },
    };
    for (const { manifest, line } of canaries) {
        const owner = (await db.query("SELECT user_id FROM veo_accounts WHERE tenant_id=$1 AND role='owner' AND active LIMIT 1", [manifest.tenant_id])).rows[0];
        assert(owner);
        assert.equal(await readEventArchiveRecord(adapter, owner.user_id, manifest.page_id, JSON.parse(line).event_key,
            { laptopRead: (m, options) => readLaptopArchive(m, { ...options, env }) }), line);
        report.ownerReaderChecks++;
    }
    report.passed = true;
} catch (error) { report.passed = false;report.error = error.message;report.code = error.code;process.exitCode = 1; }
finally {
    if (db) await db.end().catch(() => {});
    await new Promise(resolve => { server.close(resolve);server.closeAllConnections(); });
    report.finished_at = new Date().toISOString();await fs.writeFile(directory + '/report.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
