import fs from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { ROOT, repo, runtime, client, assertCluster, digest, writeJson } from './runtime-common.mjs';
import { assertProjectCredentials } from '../lib/database-migration-safety.mjs';

const c = await runtime();
if (c.phase !== 'migration') throw Error('File import requires an inactive migration database');
const reconciliation = JSON.parse(await fs.readFile(path.join(ROOT, 'evidence/full-data-reconciliation.json'), 'utf8'));
if (!reconciliation.passed || reconciliation.instance !== c.instance) throw Error('Full data reconciliation must pass first');
const env = parseEnv((await fs.readFile(path.join(repo, '.env.local'), 'utf8')).replace(/^\uFEFF/, ''));
const sourceConfig = assertProjectCredentials(env, 'mjuluaqrvbnycisnarzi');
const source = new pg.Client({ connectionString: sourceConfig.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-file-migration-read-only', connectionTimeoutMillis: 8000, statement_timeout: 8000,
    query_timeout: 10000, options: '-c default_transaction_read_only=on' });
source.on('error', () => {});
const db = client(c), directory = path.join(ROOT, 'files'), backup = path.join(ROOT, 'backups/imported-files');
await fs.mkdir(directory, { recursive: true }); await fs.mkdir(backup, { recursive: true });
for (const folder of [directory, backup]) if ((await fs.lstat(folder)).isSymbolicLink() || await fs.realpath(folder) !== folder) throw Error('File migration path differs');
const report = { at: new Date().toISOString(), instance: c.instance, sourceProject: sourceConfig.project, files: [], failures: [],
    sourceWrites: 0, productionSwitched: false };
try {
    await db.connect(); await assertCluster(db, c); await source.connect();
    const objects = (await db.query('SELECT id,bucket_id,name,metadata,version FROM storage.objects ORDER BY bucket_id,name')).rows;
    const live = new Map((await source.query('SELECT id,bucket_id,name,metadata,version FROM storage.objects')).rows.map(row => [row.id, row]));
    await writeJson(path.join(ROOT, 'evidence/source-storage-objects.json'), { at: report.at, objects });
    for (const object of objects) {
        try {
            const current = live.get(object.id);
            if (!current || current.bucket_id !== object.bucket_id || current.name !== object.name || current.version !== object.version) throw Error('Source file version changed since the snapshot; retain the snapshot and recapture');
            const key = digest(object.bucket_id + '\0' + object.name), file = path.join(directory, key), copy = path.join(backup, key);
            let bytes;
            try { const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Unexpected migrated file'); bytes = await fs.readFile(file); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (!bytes) {
                const url = new URL('/storage/v1/object/authenticated/' + encodeURIComponent(object.bucket_id) + '/' + object.name.split('/').map(encodeURIComponent).join('/'), env.NEXT_PUBLIC_SUPABASE_URL);
                const response = await fetch(url, { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY },
                    redirect: 'error', signal: AbortSignal.timeout(20000) });
                if (!response.ok) throw Error('Source file download failed: HTTP ' + response.status);
                const declared = Number(response.headers.get('content-length'));
                if (declared > 64 * 1024 ** 2) throw Error('Unexpectedly large source object');
                bytes = Buffer.from(await response.arrayBuffer());
                if (bytes.length > 64 * 1024 ** 2) throw Error('Source object exceeds the file bound');
                await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
            }
            if (bytes.length !== Number(object.metadata?.size)) throw Error('Source file size differs from the consistent snapshot');
            const sha256 = digest(bytes);
            if (object.metadata?.sha256 && object.metadata.sha256 !== sha256) throw Error('Source file checksum differs');
            try { await fs.copyFile(file, copy, fs.constants.COPYFILE_EXCL); }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
            if (digest(await fs.readFile(copy)) !== sha256) throw Error('Independent local file copy differs');
            const stored = await source.query('SELECT version FROM storage.objects WHERE id=$1', [object.id]);
            if (stored.rows[0]?.version !== object.version) throw Error('Source object changed during download');
            await db.query("UPDATE storage.objects SET metadata=metadata||jsonb_build_object('sha256',$2::text) WHERE id=$1 AND version IS NOT DISTINCT FROM $3", [object.id, sha256, object.version]);
            report.files.push({ id: object.id, bucket: object.bucket_id, name: object.name, version: object.version, key, bytes: bytes.length, sha256 });
        } catch (error) { report.failures.push({ id: object.id, bucket: object.bucket_id, reason: error.message }); }
        if ((report.files.length + report.failures.length) % 40 === 0) console.log(JSON.stringify({ stage: 'copying-private-files', copied: report.files.length, failed: report.failures.length, total: objects.length }));
    }
    report.expectedFiles = objects.length; report.passed = report.failures.length === 0 && report.files.length === objects.length;
} finally { await source.end().catch(() => {}); await db.end().catch(() => {}); }
report.finishedAt = new Date().toISOString();
await writeJson(path.join(ROOT, 'evidence/file-migration.json'), report);
console.log(JSON.stringify({ passed: report.passed, files: report.files.length, bytes: report.files.reduce((sum, file) => sum + file.bytes, 0), failures: report.failures, productionSwitched: false }));
if (!report.passed) process.exitCode = 1;
