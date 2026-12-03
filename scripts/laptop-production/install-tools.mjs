import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { ROOT, writeJson } from './config.mjs';

const version = '17.12', archive = `postgresql-${version}-2-windows-x64-binaries.zip`;
const origin = 'https://get.enterprisedb.com/postgresql/';
const tools = path.join(ROOT, 'tools');
await fs.mkdir(tools, { recursive: true });
if (await fs.realpath(ROOT) !== path.resolve(ROOT) || (await fs.lstat(ROOT)).isSymbolicLink()) throw Error('Production root must be a real private directory');
const checksum = await fetch(origin + archive + '.sha256', { signal: AbortSignal.timeout(20000) });
if (!checksum.ok) throw Error('Official PostgreSQL checksum is unavailable');
const expected = /\b[a-f0-9]{64}\b/i.exec(await checksum.text())?.[0].toLowerCase();
if (!expected) throw Error('Official PostgreSQL checksum has an unexpected format');
async function hash(file) {
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    return digest.digest('hex');
}
const file = path.join(tools, archive);
let present = false;
try { present = (await fs.stat(file)).isFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
if (!present) {
    const response = await fetch(origin + archive, { signal: AbortSignal.timeout(600000) });
    if (!response.ok || !response.body) throw Error('Official PostgreSQL download failed: ' + response.status);
    const temporary = file + '.' + randomUUID() + '.partial';
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    if (await hash(temporary) !== expected) throw Error('PostgreSQL archive checksum differs; retain the download for inspection');
    await fs.rename(temporary, file);
}
if (await hash(file) !== expected) throw Error('Existing PostgreSQL archive checksum differs');
function run(command, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { windowsHide: true, env: { ...process.env, PATH: path.join(tools, 'pgsql/bin') + ';' + process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', value => stdout += value); child.stderr.on('data', value => stderr += value);
        child.on('error', reject); child.on('exit', code => code === 0 ? resolve(stdout) : reject(Error(stderr || 'Tool failed: ' + command)));
    });
}
const entries = (await run('tar.exe', ['-tf', file])).trim().split(/\r?\n/);
if (!entries.length || entries.some(entry => !entry.startsWith('pgsql/') || entry.split(/[\\/]/).includes('..') || entry.includes(':'))) throw Error('Unexpected PostgreSQL archive paths');
const binary = path.join(tools, 'pgsql/bin/postgres.exe');
try {
    const installed = await run(binary, ['--version']);
    if (!installed.includes(version)) throw Error('Refuse to overwrite another PostgreSQL toolset');
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.log(JSON.stringify({ stage: 'extracting', postgres: version }));
    await run('tar.exe', ['-xf', file, '-C', tools]);
}
const vectorSource = 'D:/VEO-Local-Test/tools/pgsql';
await fs.copyFile(path.join(vectorSource, 'lib/vector.dll'), path.join(tools, 'pgsql/lib/vector.dll'));
const vectorFiles = (await fs.readdir(path.join(vectorSource, 'share/extension'))).filter(name => /^vector(?:--.*\.sql|\.control)$/.test(name));
if (!vectorFiles.includes('vector.control') || !vectorFiles.includes('vector--0.8.2.sql')) throw Error('Verified pgvector 0.8.2 build files are missing');
for (const name of vectorFiles) await fs.copyFile(path.join(vectorSource, 'share/extension', name), path.join(tools, 'pgsql/share/extension', name));
await fs.mkdir(path.join(tools, 'postgrest'), { recursive: true });
await fs.copyFile('D:/VEO-Local-Test/tools/postgrest/postgrest.exe', path.join(tools, 'postgrest/postgrest.exe'));
const report = { at: new Date().toISOString(), postgres: (await run(binary, ['--version'])).trim(),
    postgresArchive: archive, archiveSha256: expected, source: origin + archive,
    pgvector: '0.8.2', vectorSha256: await hash(path.join(tools, 'pgsql/lib/vector.dll')),
    postgrest: (await run(path.join(tools, 'postgrest/postgrest.exe'), ['--version'])).trim(),
    postgrestSha256: await hash(path.join(tools, 'postgrest/postgrest.exe')) };
await writeJson(path.join(ROOT, 'evidence/tools.json'), report);
console.log(JSON.stringify(report));
