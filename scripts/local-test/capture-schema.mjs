import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import { assertProjectCredentials } from '../lib/database-migration-safety.mjs';
const root = 'D:/VEO-Local-Test';
const inventory = JSON.parse(await fs.readFile(path.join(root, 'evidence/source-inventory.json'), 'utf8'));
if (!inventory.passed || Math.floor(inventory.version.number / 10000) !== 17) throw Error('Verified PostgreSQL 17 source inventory required');
const env = parseEnv(await fs.readFile('.env.local', 'utf8'));
const { connectionString } = assertProjectCredentials(env, inventory.source_project);
const url = new URL(connectionString);
const file = path.join(root, 'evidence/source-schema.sql');
const binary = path.resolve('.vercel/physical-reclaim-20261202/tools/pgsql/bin');
await new Promise((resolve, reject) => {
    const child = spawn(path.join(binary, 'pg_dump.exe'), ['--schema-only', '--no-owner', '--no-privileges',
        ...['public','app_private','extensions','auth','storage'].flatMap(s => ['--schema', s]), '--file', file], {
        windowsHide: true, env: { ...process.env, PATH: binary + ';' + process.env.PATH,
            PGHOST: url.hostname, PGPORT: url.port || '5432', PGDATABASE: url.pathname.slice(1),
            PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGSSLMODE: 'require',
            PGCONNECT_TIMEOUT: '8', PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=1000' },
        stdio: ['ignore', 'ignore', 'pipe'] });
    let error = '';child.stderr.on('data', chunk => { error += chunk; });child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(Error(error)));
});
const bytes = await fs.readFile(file);
const report = { source_project: inventory.source_project, version: inventory.version, at: new Date().toISOString(),
    file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), source_writes: 0, schema_only: true };
await fs.writeFile(path.join(root, 'evidence/source-schema-manifest.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
