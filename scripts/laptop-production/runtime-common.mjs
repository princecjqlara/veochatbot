import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { ROOT, repo, readJson, writeJson } from './config.mjs';
export { ROOT, repo, readJson, writeJson };
export const RUNTIME = path.join(ROOT, 'runtime-config.json');
export const digest = value => createHash('sha256').update(value).digest('hex');
export async function hashFile(file) { const value = createHash('sha256'); for await (const chunk of createReadStream(file)) value.update(chunk); return value.digest('hex'); }
export function ident(value) { if (!/^[a-z_][a-z0-9_]*$/.test(value)) throw Error('Invalid local SQL identifier'); return '"' + value + '"'; }
export async function runtime() {
    for (const file of [ROOT, RUNTIME, path.join(ROOT, '.veo-production.json')]) if ((await fs.lstat(file)).isSymbolicLink()) throw Error('Production identity paths cannot be links');
    if (await fs.realpath(ROOT) !== path.resolve(ROOT)) throw Error('Production directory differs');
    const c = await readJson(RUNTIME), marker = await readJson(path.join(ROOT, '.veo-production.json'));
    if (c.kind !== 'veo-local-production-v1' || c.instance !== marker.instance || c.root !== path.resolve(ROOT)
        || !/^veo_production(?:_[a-z0-9_]+)?$/.test(c.database) || c.pgPort !== 55450 || c.restPort !== 54341 || c.servicePort !== 54342 || c.appPort !== 3220)
        throw Error('Production database identity differs');
    return c;
}
export const pgTool = name => path.join(ROOT, 'tools/pgsql/bin', name + '.exe');
export function pgEnv(c, database = c.database) {
    return { PATH: path.join(ROOT, 'tools/pgsql/bin') + ';' + process.env.PATH, PGHOST: '127.0.0.1', PGPORT: String(c.pgPort),
        PGUSER: 'postgres', PGPASSWORD: c.pgPassword, PGDATABASE: database, PGSSLMODE: 'disable', PGTZ: 'UTC', PGCONNECT_TIMEOUT: '5' };
}
export function client(c, database = c.database, listener = false) {
    if (database !== 'postgres' && !/^veo_production(?:_[a-z0-9_]+)?$/.test(database)) throw Error('Unexpected local production database');
    const db = new pg.Client({ host: '127.0.0.1', port: c.pgPort, database, user: listener ? 'veo_listener' : 'postgres',
        password: listener ? c.listenerPassword : c.pgPassword, connectionTimeoutMillis: 5000, statement_timeout: 15000,
        query_timeout: 18000, application_name: 'veo-local-production' });
    db.on('error', () => {}); return db;
}
export async function assertCluster(db, c) {
    const row = (await db.query("SELECT current_setting('data_directory') directory,current_setting('port')::int port,(pg_control_system()).system_identifier::text id")).rows[0];
    if (path.resolve(row.directory) !== path.resolve(ROOT, 'database') || row.port !== c.pgPort || row.id !== c.clusterSystemId) throw Error('Local production cluster identity differs');
}
export async function assertDatabase(db, c) {
    const row = (await db.query('SELECT current_database() database,instance::text,kind FROM local_backend_control.identity')).rows[0];
    if (row?.database !== c.database || row.instance !== c.instance || row.kind !== c.kind) throw Error('Production database marker differs');
}
export function command(exe, args, env = {}, options = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(exe, args, { cwd: repo, windowsHide: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], ...options });
        let stdout = '', stderr = '';
        child.stdout?.on('data', value => stdout += value); child.stderr?.on('data', value => stderr += value);
        child.on('error', reject); child.on('exit', code => { child.stdout?.destroy(); child.stderr?.destroy();
            code === 0 ? resolve({ stdout, stderr }) : reject(Object.assign(Error(stderr || stdout || 'Local command failed'), { code })); });
    });
}
export function sign(c, claims, expires = 300) {
    const payload = Buffer.from(JSON.stringify({ ...claims, instance: c.instance, exp: Math.floor(Date.now() / 1000) + expires })).toString('base64url');
    return payload + '.' + createHmac('sha256', c.storageSecret).update(payload).digest('base64url');
}
export function verify(c, token) {
    const [payload, signature, extra] = String(token || '').split('.');
    const actual = Buffer.from(signature || '', 'base64url'), expected = createHmac('sha256', c.storageSecret).update(payload || '').digest();
    if (extra || actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw Object.assign(Error('Invalid capability'), { status: 403 });
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (value.instance !== c.instance || !Number.isFinite(value.exp) || value.exp <= Date.now() / 1000) throw Object.assign(Error('Expired capability'), { status: 403 });
    return value;
}
