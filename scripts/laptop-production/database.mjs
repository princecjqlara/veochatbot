import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ROOT, RUNTIME, runtime, readJson, writeJson, pgTool, pgEnv, command, client, ident, assertCluster, hashFile } from './runtime-common.mjs';
import { loadConfig } from './config.mjs';

const action = process.argv[2];
if (!['init', 'start', 'status', 'restore'].includes(action)) throw Error('Use init, start, status, or restore');
async function start(c) {
    try { await command(pgTool('pg_ctl'), ['status', '-D', path.join(ROOT, 'database')], pgEnv(c, 'postgres')); }
    catch { await command(pgTool('pg_ctl'), ['start', '-D', path.join(ROOT, 'database'), '-l', path.join(ROOT, 'postgres.log'), '-w', '-t', '30'], pgEnv(c, 'postgres')); }
}
if (action === 'init') {
    const server = await loadConfig();
    if (server.phase !== 'preparation' || !server.destinationLaptop) throw Error('Identified destination in preparation required');
    try { await fs.access(RUNTIME); throw Error('Production database is already initialized'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const c = { kind: 'veo-local-production-v1', instance: server.instance, root: path.resolve(ROOT), database: 'veo_production',
        pgPort: 55450, restPort: 54341, servicePort: 54342, appPort: 3220, phase: 'migration',
        pgPassword: randomBytes(32).toString('hex'), restPassword: randomBytes(32).toString('hex'), listenerPassword: randomBytes(32).toString('hex'),
        jwtSecret: randomBytes(48).toString('hex'), storageSecret: randomBytes(48).toString('hex'), controlSecret: randomBytes(48).toString('hex'),
        fileQuota: 100 * 1024 ** 3, databaseBudgetBytes: 100 * 1024 ** 3, diskReserveBytes: 10 * 1024 ** 3, created: new Date().toISOString() };
    const passwordFile = path.join(ROOT, '.initialize-password'); await fs.writeFile(passwordFile, c.pgPassword, { flag: 'wx', mode: 0o600 });
    try { await command(pgTool('initdb'), ['-D', path.join(ROOT, 'database'), '-U', 'postgres', '--pwfile', passwordFile, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C'], pgEnv(c, 'postgres')); }
    finally { await fs.unlink(passwordFile); }
    await fs.appendFile(path.join(ROOT, 'database/postgresql.conf'), "\nlisten_addresses='127.0.0.1'\nport=55450\nshared_buffers=128MB\nmax_connections=32\nwork_mem=4MB\nmaintenance_work_mem=32MB\nmax_parallel_workers_per_gather=0\njit=off\nshared_preload_libraries='pg_stat_statements'\ntimezone='UTC'\n");
    await fs.writeFile(path.join(ROOT, 'database/pg_hba.conf'), 'host all all 127.0.0.1/32 scram-sha-256\nhost all all ::1/128 reject\n');
    await start(c);
    const db = client(c, 'postgres'); await db.connect();
    try { c.clusterSystemId = (await db.query('SELECT (pg_control_system()).system_identifier::text id')).rows[0].id; }
    finally { await db.end(); }
    await writeJson(RUNTIME, c); await writeJson(path.join(ROOT, '.veo-production.json'), { kind: c.kind, instance: c.instance, clusterSystemId: c.clusterSystemId });
    console.log(JSON.stringify({ initialized: true, instance: c.instance, port: c.pgPort, database: c.database, phase: c.phase }));
} else {
    const c = await runtime(); await start(c);
    if (action === 'restore') {
        if (c.phase !== 'migration') throw Error('Restore refuses an activated production database');
        const reference = await readJson(path.join(ROOT, 'source-snapshot.json')), manifest = await readJson(reference.manifest);
        if (!manifest.passed || manifest.project !== 'mjuluaqrvbnycisnarzi') throw Error('Verified VEO snapshot required');
        if (await hashFile(manifest.dump.file) !== manifest.dump.sha256) throw Error('Source snapshot checksum differs');
        const admin = client(c, 'postgres'); await admin.connect();
        try {
            await assertCluster(admin, c);
            if ((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [c.database])).rowCount) throw Error('Restore target already exists; preserve it for reconciliation');
            for (const role of ['anon', 'authenticated', 'service_role', 'supabase_auth_admin', 'supabase_storage_admin', 'supabase_admin', 'dashboard_user', 'pgbouncer', 'authenticator', 'veo_listener']) {
                if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount) await admin.query('CREATE ROLE ' + ident(role) + (role === 'service_role' ? ' NOLOGIN BYPASSRLS' : ' NOLOGIN'));
            }
            await admin.query("ALTER ROLE authenticator LOGIN NOINHERIT PASSWORD '" + c.restPassword + "';ALTER ROLE veo_listener LOGIN PASSWORD '" + c.listenerPassword + "';GRANT service_role TO authenticator");
            await admin.query('CREATE DATABASE ' + ident(c.database));
        } finally { await admin.end(); }
        const original = await fs.readFile(path.join(manifest.directory, 'source-schema.sql'), 'utf8');
        const schema = original.replace(/^CREATE SCHEMA public;\r?$/m, '').replace(/^CREATE SCHEMA extensions;\r?$/m, '');
        const prefix = "CREATE SCHEMA extensions;CREATE EXTENSION vector VERSION '0.8.2' SCHEMA extensions;CREATE EXTENSION pgcrypto SCHEMA extensions;CREATE EXTENSION pg_trgm SCHEMA extensions;CREATE EXTENSION \"uuid-ossp\" SCHEMA extensions;CREATE EXTENSION pg_stat_statements SCHEMA extensions;\n";
        const localSchema = path.join(manifest.directory, 'local-schema.sql'); await fs.writeFile(localSchema, prefix + schema);
        const schemaLog = await fs.open(path.join(manifest.directory, 'restore-schema.log'), 'wx', 0o600);
        try { await command(pgTool('psql'), ['-X', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-f', localSchema], pgEnv(c), { stdio: ['ignore', schemaLog.fd, schemaLog.fd] }); }
        finally { await schemaLog.close(); }
        const log = await fs.open(path.join(manifest.directory, 'restore-data.log'), 'wx', 0o600);
        try { await command(pgTool('pg_restore'), ['--data-only', '--no-owner', '--no-privileges', '--single-transaction', '--exit-on-error', '--disable-triggers', '-d', c.database, manifest.dump.file], pgEnv(c), { stdio: ['ignore', log.fd, log.fd] }); }
        finally { await log.close(); }
        await writeJson(path.join(ROOT, 'evidence/database-restore.json'), { at: new Date().toISOString(), passed: true, database: c.database, instance: c.instance,
            sourceDumpSha256: manifest.dump.sha256, snapshotManifest: reference.manifest, dataReconciliationPending: true, productionSwitched: false });
        console.log(JSON.stringify({ restored: true, database: c.database, dataReconciliationPending: true, productionSwitched: false }));
    } else {
        const db = client(c, 'postgres'); await db.connect();
        try { await assertCluster(db, c); console.log(JSON.stringify({ databaseServer: true, version: (await db.query('SHOW server_version')).rows[0].server_version, port: c.pgPort, phase: c.phase })); }
        finally { await db.end(); }
    }
}
