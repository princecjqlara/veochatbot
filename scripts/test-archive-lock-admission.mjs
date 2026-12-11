// Real PostgreSQL 17, two independent connections. Only a local synthetic
// fixture is used. The production database and its credentials are not read.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { digest } from './lib/database-migration-safety.mjs';

const root = path.resolve('.vercel/physical-reclaim-20261202'), binary = path.join(root, 'tools/pgsql/bin'), data = path.join(root, 'tools/local-data');
assert(fs.existsSync(path.join(binary, 'pg_ctl.exe')) && fs.existsSync(path.join(data, 'PG_VERSION')), 'Existing isolated PostgreSQL 17 test tools required');
const file = 'supabase/migrations/202612020004_veo_archive_lock_admission.sql', migration = fs.readFileSync(file, 'utf8');
const report = { at: new Date().toISOString(), migration_sha256: digest(migration), production_connections: 0, checks: [] };
const config = { host: '127.0.0.1', port: 55439, user: 'postgres', database: 'postgres', connectionTimeoutMillis: 4000, query_timeout: 4000 };
const db = new pg.Client(config), holder = new pg.Client(config);
let started = false;
const command = args => new Promise((resolve, reject) => {
    const child = spawn(path.join(binary, 'pg_ctl.exe'), args, { windowsHide: true,
        env: { ...process.env, PATH: binary + ';' + process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
    child.on('error', reject); child.on('exit', code => resolve({ code, output }));
});
try {
    assert.equal((await command(['status', '-D', data])).code, 3, 'Local test cluster is already in use');
    const launch = await command(['start', '-D', data, '-l', path.join(root, 'local-server.log'), '-o',
        '-h 127.0.0.1 -p 55439 -c shared_buffers=16MB -c max_connections=15 -c max_wal_senders=0 -c wal_level=minimal', '-w', '-t', '20']);
    assert.equal(launch.code, 0, launch.output); started = true;
    await db.connect(); await holder.connect();
    assert((await db.query('SHOW server_version')).rows[0].server_version.startsWith('17.'));
    await db.query('BEGIN');
    await db.query(`CREATE SCHEMA app_private;CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE fixture_archive_health(value jsonb);
        INSERT INTO fixture_archive_health VALUES('{"metrics_fresh":true,"resource_metrics_fresh":true,"resource_pressure":false,
            "disk_available_bytes":1073741824,"resources":{"memory_available_bytes":134217728,"load_1m":0.2,"load_5m":0.2,"cpu_count":2}}');
        CREATE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT value FROM fixture_archive_health$$;`);
    const original = fs.readFileSync('supabase/migrations/202612020002_veo_completed_event_archives.sql', 'utf8').replace(/\r\n/g, '\n')
        .match(/CREATE FUNCTION app_private\.veo_archive_capacity\(\) RETURNS void[\s\S]*?END \$\$;/)[0];
    await db.query(original);
    // Install inside the outer fixture transaction; remove wrapper BEGIN/COMMIT.
    const sql = migration.replace(/^\s*(BEGIN|COMMIT);\s*$/gm, '');
    await db.query(sql); await db.query(sql);
    report.checks.push('idempotent patch on PostgreSQL 17');
    const lock = "hashtextextended('veo-heavy-background-capacity',0)";
    await db.query("SET lock_timeout='500ms'");
    await holder.query('SELECT pg_advisory_lock(' + lock + ')');
    let releaseError;
    const release = new Promise(resolve => setTimeout(() => holder.query('SELECT pg_advisory_unlock(' + lock + ')')
        .catch(error => { releaseError = error; }).finally(resolve), 80));
    let start = performance.now(); await db.query('SELECT app_private.veo_archive_capacity()');
    report.short_contention_ms = +(performance.now() - start).toFixed(2); await release; if (releaseError) throw releaseError;
    assert(report.short_contention_ms >= 50 && report.short_contention_ms < 500);
    assert.equal((await db.query('SHOW lock_timeout')).rows[0].lock_timeout, '500ms');
    // The successful transaction lock belongs to the fixture transaction. A
    // savepoint rollback releases it before testing an independent holder.
    await db.query('ROLLBACK');
    // Recreate only this rolled-back synthetic fixture for further tests.
    await db.query('BEGIN');
    await db.query(`CREATE SCHEMA app_private;CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE fixture_archive_health(value jsonb);INSERT INTO fixture_archive_health VALUES('{"metrics_fresh":true,"resource_metrics_fresh":true,"resource_pressure":false,
        "disk_available_bytes":1073741824,"resources":{"memory_available_bytes":134217728,"load_1m":0.2,"load_5m":0.2,"cpu_count":2}}');
        CREATE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT value FROM fixture_archive_health$$;`);
    await db.query(original); await db.query(sql); await db.query("SET lock_timeout='0'");
    await holder.query('SELECT pg_advisory_lock(' + lock + ')');
    await db.query('SAVEPOINT wait_test'); start = performance.now();
    await assert.rejects(db.query('SELECT app_private.veo_archive_capacity()'), error => error.code === '55P03');
    report.long_contention_ms = +(performance.now() - start).toFixed(2);
    assert(report.long_contention_ms >= 200 && report.long_contention_ms < 700);
    await db.query('ROLLBACK TO wait_test');
    assert.equal((await db.query('SHOW lock_timeout')).rows[0].lock_timeout, '0');
    await db.query("SET lock_timeout='40ms';SAVEPOINT strict_test"); start = performance.now();
    await assert.rejects(db.query('SELECT app_private.veo_archive_capacity()'), error => error.code === '55P03');
    report.stricter_caller_ms = +(performance.now() - start).toFixed(2);
    assert(report.stricter_caller_ms >= 25 && report.stricter_caller_ms < 200);
    await db.query('ROLLBACK TO strict_test');
    await holder.query('SELECT pg_advisory_unlock(' + lock + ')');
    await db.query("UPDATE fixture_archive_health SET value=jsonb_set(value,'{resources,memory_available_bytes}','0');SAVEPOINT pressure_test");
    await assert.rejects(db.query('SELECT app_private.veo_archive_capacity()'), error => error.code === '55P03');
    await db.query('ROLLBACK TO pressure_test');
    report.checks.push('brief lock contention admitted once', 'sustained lock contention capped at 250 ms',
        'stricter caller deadline preserved', 'caller lock timeout restored', 'low-memory resource rejection unchanged');
    report.passed = true;
} catch (error) { report.passed = false; report.error = error.message; report.code = error.code; process.exitCode = 1; }
finally {
    await db.query('ROLLBACK').catch(() => {}); await holder.query('SELECT pg_advisory_unlock_all()').catch(() => {});
    await db.end().catch(() => {}); await holder.end().catch(() => {});
    if (started) {
        const stopped = await command(['stop', '-D', data, '-m', 'fast', '-w', '-t', '20']);
        report.local_server_stopped = stopped.code === 0;
        if (!report.local_server_stopped) { report.passed = false; process.exitCode = 1; }
    }
    fs.mkdirSync('.vercel/storage-options-20261202', { recursive: true });
    fs.writeFileSync('.vercel/storage-options-20261202/archive-lock-local.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
