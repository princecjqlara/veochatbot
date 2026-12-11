import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import pg from 'pg';

export const ROOT = 'D:/VEO-Local-Test';
export const CONFIG = path.join(ROOT, 'pilot.json');
export const repo = path.resolve(import.meta.dirname, '../..');
export const digest = value => createHash('sha256').update(value).digest('hex');
export const ident = value => { if (!/^[a-z_][a-z_0-9]*$/.test(value)) throw Error('Invalid SQL identifier');return '"' + value + '"'; };
export async function json(file) { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
export async function save(file, value) { await fs.mkdir(path.dirname(file), { recursive: true });await fs.writeFile(file, JSON.stringify(value, null, 2)); }
export async function config() {
    for(const file of [CONFIG,path.join(ROOT,'.veo-local-test.json')])if((await fs.lstat(file)).isSymbolicLink())throw Error('Pilot identity files must not be links');
    const c = await json(CONFIG), marker = await json(path.join(ROOT, '.veo-local-test.json'));
    if (c.kind !== 'veo-isolated-pilot-v1' || marker.instance !== c.instance || c.root !== path.resolve(ROOT)
        || c.database !== 'veo_local_pilot' || c.pgPort !== 55440 || c.restPort !== 54331 || c.servicePort !== 54332 || c.appPort !== 3210)
        throw Error('Local pilot identity/configuration differs');
    if (await fs.realpath(ROOT) !== path.resolve(ROOT) || (await fs.lstat(ROOT)).isSymbolicLink()) throw Error('Pilot root must be a real directory');
    return c;
}
export function client(c, database = c.database, admin = true) {
    if (!/^veo_local_(pilot|restore_[a-z0-9_]+)$/.test(database) && database !== 'postgres') throw Error('Unexpected local database');
    const db = new pg.Client({ host: '127.0.0.1', port: c.pgPort, user: admin ? 'postgres' : 'veo_listener',
        password: admin ? c.pgPassword : c.listenerPassword, database, connectionTimeoutMillis: 3000,
        statement_timeout: 15000, query_timeout: 18000, application_name: 'veo-isolated-local-pilot' });
    db.on('error', () => {});return db;
}
export async function assertDatabase(db, c, database = c.database) {
    const row = (await db.query('SELECT current_database() name,instance::text,kind FROM pilot_control.identity')).rows[0];
    if (row?.name !== database || row.instance !== c.instance || row.kind !== c.kind) throw Error('Test database identity marker required');
    return row;
}
export function command(exe, args, env = {}, options = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(exe, args, { cwd: repo, windowsHide: true, env: { ...process.env, ...env }, stdio: ['ignore','pipe','pipe'], ...options });
        let stdout = '', stderr = '';child.stdout?.on('data', b => { stdout += b; });child.stderr?.on('data', b => { stderr += b; });
        child.on('error', reject);child.on('exit', code => { child.stdout?.destroy();child.stderr?.destroy();
            code === 0 ? resolve({ stdout, stderr }) : reject(Object.assign(Error(stderr || stdout || `Command failed (${code})`), { code })); });
    });
}
export function pgEnv(c, database = c.database) { return { PATH: path.join(ROOT, 'tools/pgsql/bin') + ';' + process.env.PATH,
    PGHOST: '127.0.0.1', PGPORT: String(c.pgPort), PGUSER: 'postgres', PGPASSWORD: c.pgPassword, PGDATABASE: database, PGSSLMODE: 'disable' }; }
export const pgTool = name => path.join(ROOT, 'tools/pgsql/bin', name + '.exe');
export function sign(c, claims, expires = 300) {
    const payload = Buffer.from(JSON.stringify({ ...claims, instance: c.instance, exp: Math.floor(Date.now()/1000) + expires })).toString('base64url');
    return payload + '.' + createHmac('sha256', c.storageSecret).update(payload).digest('base64url');
}
export function verify(c, token) {
    const [payload, mac, extra] = String(token || '').split('.');
    const expected = createHmac('sha256', c.storageSecret).update(payload || '').digest();
    const actual = Buffer.from(mac || '', 'base64url');
    if (extra || expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw Object.assign(Error('Invalid capability'), { status: 403 });
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (value.instance !== c.instance || !Number.isFinite(value.exp) || value.exp <= Date.now()/1000) throw Object.assign(Error('Expired capability'), { status: 403 });
    return value;
}
