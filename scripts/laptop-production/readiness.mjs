import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ROOT, runtime, client, assertCluster, assertDatabase, readJson, writeJson } from './runtime-common.mjs';
import { loadConfig } from './config.mjs';

// Local evidence only. This command never connects to the hosted database,
// enables workers, changes routing or writes business records.
const c = await runtime(), server = await loadConfig();
if (c.phase !== 'migration') throw Error('This readiness report is for an inactive migration');
if (server.instance !== c.instance) throw Error('Gateway and database instance identities differ');
const report = { at: new Date().toISOString(), instance: c.instance, phase: c.phase,
    hostedDatabaseAccess: false, sourceWrites: 0, publicRoutingChanged: false,
    productionSwitched: false, checks: {}, blockers: [] };
async function evidence(name, validate = () => true) {
    try {
        const value = await readJson(path.join(ROOT, 'evidence', name + '.json'));
        const passed = value.passed === true && (!value.instance || value.instance === c.instance) && validate(value);
        report.checks[name] = { passed, at: value.finishedAt || value.at || value.recordedAt };
        if (!passed) report.blockers.push('Current local evidence is incomplete: ' + name);
        return value;
    } catch {
        report.checks[name] = { passed: false };
        report.blockers.push('Current local evidence is missing: ' + name);
        return null;
    }
}
const db = client(c);
try {
    await db.connect(); await assertCluster(db, c); await assertDatabase(db, c);
    report.localDatabase = (await db.query(`SELECT current_database() database,
        pg_database_size(current_database())::text bytes,
        (SELECT count(*)::int FROM public.users) accounts,
        (SELECT count(*)::int FROM public.pages) pages,
        (SELECT count(*)::int FROM storage.objects) files`)).rows[0];
    const migration = await db.query("SELECT version FROM app_private.schema_migrations WHERE version='202612030003'");
    report.checks.salaryDailySeedApplied = migration.rowCount === 1;
    if (!report.checks.salaryDailySeedApplied) report.blockers.push('Local salary queue efficiency migration is missing');
} catch (error) {
    report.checks.localDatabase = false;
    report.blockers.push('Local database verification failed: ' + (error.code || 'identity or connection'));
} finally { await db.end().catch(() => {}); }
try {
    const response = await fetch('http://127.0.0.1:' + c.servicePort + '/health', { signal: AbortSignal.timeout(3000) });
    const health = await response.json();
    report.checks.localService = response.ok && health.instance === c.instance && health.phase === 'migration'
        && health.schedulerEnabled === false && health.children?.length === 2 && health.children.every(child => child.running);
} catch { report.checks.localService = false; }
if (!report.checks.localService) report.blockers.push('Local migration service is not healthy');
try {
    const response = await fetch('http://127.0.0.1:' + server.gatewayPort + '/api/auth/providers', { signal: AbortSignal.timeout(3000) });
    report.checks.gatewayRequiresOriginKey = response.status === 403;
    await response.body?.cancel();
} catch { report.checks.gatewayRequiresOriginKey = false; }
if (!report.checks.gatewayRequiresOriginKey) report.blockers.push('Protected gateway verification is incomplete');

await evidence('full-data-reconciliation'); await evidence('file-migration');
await evidence('efficiency-migrations');
await evidence('efficiency-regression'); await evidence('tests');
const build = await evidence('build');
await evidence('public-artifact-scan', value => value.at >= build?.at);
await evidence('acceptance', value => value.finishedAt >= build?.at && value.checks?.keepaliveDoesNotRefreshScreens === true);
await evidence('restart-test', value => value.at >= build?.at);
const frontend = await evidence('frontend-build');
await evidence('frontend-smoke', value => value.directory === frontend?.directory && value.at >= frontend?.at);
const backup = await evidence('backup-restore', value => value.at >= build?.at);
report.backup = backup ? { verifiedLocalRestore: backup.passed === true, offDevice: backup.offDevice === true,
    tables: backup.tables, records: backup.records, files: backup.fileCount } : null;
if (!backup?.offDevice) report.blockers.push('A verified backup outside this laptop is still required');
report.tunnelConfigured = Boolean(server.tunnelOrigin);
if (!report.tunnelConfigured) report.blockers.push('A stable HTTPS origin for Vercel forwarding is still required');
const reference = await readJson(path.join(ROOT, 'source-snapshot.json'));
const snapshot = await readJson(reference.manifest);
report.sourceSnapshot = { capturedAt: snapshot.finishedAt, continuouslySynchronized: false, finalWriterFreezeVerified: false };
report.blockers.push('Final capture with source writers stopped, followed by fresh database and file reconciliation, is still required');
report.blockers.push('Public application verification, complete recovery rehearsal and transfer to exactly one local worker owner are still required');
const disk = await fs.statfs(ROOT);
report.resources = { freeDiskBytes: disk.bavail * disk.bsize, freeMemoryBytes: os.freemem() };
report.readyForPublicCutover = report.blockers.length === 0;
await writeJson(path.join(ROOT, 'migration-readiness.json'), report);
console.log(JSON.stringify(report));
