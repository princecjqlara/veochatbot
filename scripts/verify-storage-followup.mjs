// Read normal owner routes with a short-lived verification session. Tokens and
// response contents are never logged or saved. No messages or form writes.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { createRequire } from 'node:module';
import pg from 'pg';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';
import { restoreArchive } from '../src/lib/veo-event-archive-codec.mjs';
const { encode } = createRequire(import.meta.url)('next-auth/jwt');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8')), target = assertProjectCredentials(env, 'mjuluaqrvbnycisnarzi');
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 8000, query_timeout: 4000 });
db.on('error', () => {});
const origin = 'https://veoworkspace2.vercel.app', report = { at: new Date().toISOString(), origin, checks: [] };
let cookie;
async function get(route, authenticated = true) {
    const start = performance.now(), response = await fetch(origin + route, { headers: authenticated ? { Cookie: cookie } : {},
        signal: AbortSignal.timeout(30000), redirect: 'manual' });
    const body = await response.json();
    report.checks.push({ route: route.split('?')[0], authenticated, status: response.status, ms: +(performance.now() - start).toFixed(2) });
    return { status: response.status, body };
}
try {
    await db.connect(); await db.query("SET statement_timeout='2500ms';SET default_transaction_read_only=on");
    const owner = (await db.query(`SELECT a.user_id FROM veo_accounts a JOIN users u ON u.id=a.user_id
        WHERE a.role='owner' AND a.active AND u.is_active LIMIT 1`)).rows[0];
    assert(owner, 'Active owner unavailable');
    const token = await encode({ secret: env.NEXTAUTH_SECRET, maxAge: 300, token: { id: owner.user_id } });
    cookie = '__Secure-next-auth.session-token=' + token + '; next-auth.session-token=' + token;
    const page = (await db.query('SELECT p.id FROM pages p JOIN veo_accounts a ON a.tenant_id=p.veo_tenant_id WHERE a.user_id=$1 AND p.veo_enabled ORDER BY p.id LIMIT 1', [owner.user_id])).rows[0];
    assert(page, 'Authorized Page unavailable');
    const worker = (await db.query("SELECT a.user_id FROM veo_accounts a JOIN veo_accounts owner ON owner.tenant_id=a.tenant_id WHERE owner.user_id=$1 AND a.active AND a.role IN('member','manager') ORDER BY a.user_id LIMIT 1", [owner.user_id])).rows[0];
    await db.end();
    assert.equal((await get('/api/workspace/event-archives', false)).status, 401);
    const session = await get('/api/auth/session'); assert.equal(session.status, 200); assert.equal(session.body.user?.role, 'owner');
    assert.equal((await get('/api/workspace/contacts?page_id=' + page.id)).status, 200);
    assert.equal((await get('/api/workspace/deal-reviews')).status, 200);
    const calendar = await get('/api/workspace/calendar?month=2026-12&day=2026-12-02&page_id=' + page.id
        + (process.argv.includes('--calendar-compaction') ? '&refresh=1' : ''));
    assert.equal(calendar.status, 200);
    if (process.argv.includes('--calendar-compaction') && worker) {
        const profile = await get('/api/workspace/employee-profile?' + new URLSearchParams({worker_id: worker.user_id, from: '2026-12-01', to: '2026-12-02', page_id: page.id}));
        assert.equal(profile.status, 200);
    }
    const backup = JSON.parse(fs.readFileSync('.vercel/event-archive-backups/manifest.json', 'utf8')), manifest = backup.archives[0];
    const archived = await restoreArchive(fs.readFileSync('.vercel/event-archive-backups/' + manifest.id + '.gz'), { ...manifest, sha256: manifest.raw_sha256 });
    const record = JSON.parse(archived.records[0]);
    const exact = await get('/api/workspace/event-archives?' + new URLSearchParams({ page_id: record.page_id, event_key: record.event_key }));
    assert.equal(exact.status, 200); assert.deepEqual(exact.body.record, record); report.exact_archive_record_preserved = true;
    const health = await get('/api/workspace/storage-health'); assert.equal(health.status, 200);
    report.passed = true;
} catch (error) { report.passed = false; report.error = error.message; process.exitCode = 1; }
finally {
    cookie = undefined; await db.end().catch(() => {});
    const destination = process.argv.includes('--calendar-compaction') ? '.vercel/calendar-compaction/application-checks.json'
        : '.vercel/storage-options-20261202/live-application-checks.json';
    fs.writeFileSync(destination, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
