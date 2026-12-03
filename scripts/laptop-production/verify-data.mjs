import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
import { ROOT, runtime, client, assertCluster, readJson, writeJson, pgTool, pgEnv, command, hashFile } from './runtime-common.mjs';

const c = await runtime();
if (c.phase !== 'migration') throw Error('Initial reconciliation requires an inactive migration database');
const reference = await readJson(path.join(ROOT, 'source-snapshot.json')), manifest = await readJson(reference.manifest);
if (!manifest.passed || await hashFile(manifest.dump.file) !== manifest.dump.sha256) throw Error('Source snapshot checksum differs');
const db = client(c); await db.connect();
try { await assertCluster(db, c); } finally { await db.end(); }
const original = path.join(manifest.directory, 'source-data.sql'), restored = path.join(manifest.directory, 'restored-data.sql');
async function run(exe, args, name) {
    const log = await fs.open(path.join(manifest.directory, name), 'w', 0o600);
    try { await command(pgTool(exe), args, pgEnv(c), { stdio: ['ignore', log.fd, log.fd] }); }
    finally { await log.close(); }
}
await run('pg_restore', ['--data-only', '--no-owner', '--no-privileges', '--file', original, manifest.dump.file], 'verify-source-extract.log');
await run('pg_dump', ['--data-only', '--no-owner', '--no-privileges', '--no-publications', '--no-subscriptions',
    ...['public', 'app_private', 'extensions', 'auth', 'storage'].flatMap(schema => ['--schema', schema]), '--file', restored], 'verify-local-extract.log');
async function checksums(file) {
    const tables = {}, sequences = [], modulus = (1n << 256n) - 1n;
    let current;
    for await (const line of readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
        if (current) {
            if (line === '\\.') { current = null; continue; }
            const hash = BigInt('0x' + createHash('sha256').update(line + '\n').digest('hex'));
            current.rows++; current.sum = (current.sum + hash) & modulus; current.xor ^= hash;
        } else if (line.startsWith('COPY ') && line.endsWith(' FROM stdin;')) {
            const header = line.slice(5, -12);
            if (tables[header]) throw Error('Repeated COPY table in the snapshot');
            current = tables[header] = { rows: 0, sum: 0n, xor: 0n };
        } else if (line.startsWith('SELECT pg_catalog.setval(')) sequences.push(line);
    }
    if (current) throw Error('Incomplete COPY stream');
    return { tables: Object.fromEntries(Object.entries(tables).map(([name, value]) => [name, {
        rows: value.rows, sha256Sum: value.sum.toString(16).padStart(64, '0'), sha256Xor: value.xor.toString(16).padStart(64, '0')
    }])), sequences: sequences.sort() };
}
console.log(JSON.stringify({ stage: 'comparing-all-restored-records', database: c.database }));
const source = await checksums(original), local = await checksums(restored), failures = [];
for (const name of new Set([...Object.keys(source.tables), ...Object.keys(local.tables)])) {
    if (JSON.stringify(source.tables[name]) !== JSON.stringify(local.tables[name])) failures.push({ table: name.split(' (')[0], source: source.tables[name], local: local.tables[name] });
}
if (JSON.stringify(source.sequences) !== JSON.stringify(local.sequences)) failures.push({ sequencesDiffer: true });
const report = { at: new Date().toISOString(), passed: failures.length === 0, instance: c.instance, database: c.database,
    sourceProject: manifest.project, sourceDumpSha256: manifest.dump.sha256, snapshotManifest: reference.manifest,
    tables: Object.keys(source.tables).length, rows: Object.values(source.tables).reduce((sum, value) => sum + value.rows, 0),
    source, local, failures, productionSwitched: false };
await writeJson(path.join(ROOT, 'evidence/full-data-reconciliation.json'), report);
if (failures.length) { process.exitCode = 1; console.log(JSON.stringify({ passed: false, failures })); }
else console.log(JSON.stringify({ passed: true, tables: report.tables, rows: report.rows, sequences: source.sequences.length, productionSwitched: false }));
