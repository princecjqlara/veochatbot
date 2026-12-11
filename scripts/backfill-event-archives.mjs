// Local, serial maintenance. Existing database gates and the exact deployed
// worker own eligibility, replay protection, two-copy verification and commits.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseEnv, parseArgs } from 'node:util';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';
import { assertProjectCredentials, digest } from './lib/database-migration-safety.mjs';
import { createLocalArchiveClient, backfillArchiveGroups } from './lib/event-archive-local.mjs';
import { runEventArchive } from '../src/lib/veo-event-archive-worker.mjs';

assert(process.argv[2] === 'run', 'Usage: node scripts/backfill-event-archives.mjs run [--groups 1..8] [--gzip-level 1|3]');
const { values } = parseArgs({ args: process.argv.slice(3), strict: true, allowPositionals: false,
    options: { groups: { type: 'string', default: '1' }, 'gzip-level': { type: 'string', default: '1' } } });
const groups = Number(values.groups), gzipLevel = Number(values['gzip-level']);
assert(Number.isInteger(groups) && groups >= 1 && groups <= 8, 'Choose one to eight serial groups');
assert(gzipLevel === 1 || gzipLevel === 3, 'Supported archive gzip levels are 1 and 3');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8'));
const project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
// Reuse the existing release validation rather than accepting a changed worker.
const codeFiles = ['supabase/migrations/202612020002_veo_completed_event_archives.sql',
    'src/lib/veo-event-archive-codec.mjs', 'src/lib/veo-event-archive-worker.mjs',
    'src/app/api/cron/event-archives/route.ts', 'src/app/api/workspace/event-archives/route.ts',
    'src/lib/__tests__/veo-event-archives-sql.test.ts', 'scripts/release-event-archives.mjs',
    'supabase/migrations/202612030002_veo_lossless_event_retention.sql', 'scripts/release-lossless-event-retention.mjs',
    'src/lib/veo-laptop-archive-client.mjs', 'scripts/lib/laptop-event-archive-store.mjs',
    'scripts/lib/laptop-event-archive-server.mjs', 'scripts/laptop-event-archives.mjs', 'scripts/laptop-event-archives.test.mjs',
    'scripts/test-receipt-cleanup.mjs'];
const fingerprint = digest(Buffer.from(JSON.stringify(codeFiles.map(file => [file, digest(fs.readFileSync(file))]))));
const validation = JSON.parse(fs.readFileSync('.vercel/event-archive-release/validate-local.json', 'utf8'));
assert(validation.passed && validation.fingerprint === fingerprint, 'Matching release validation required');
const db = new pg.Client({ connectionString: target.connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-local-lossless-backfill', connectionTimeoutMillis: 8000, query_timeout: 10000 });
db.on('error', () => {});
const storage = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(10000) }) },
});
const statistics = {};
const report = { at: new Date().toISOString(), project, fingerprint, requested_groups: groups, gzip_level: gzipLevel,
    vercel_invocations: 0, database_http_requests: 0, customer_messages_sent: 0, statistics };
const directory = '.vercel/lossless-next-step';
fs.mkdirSync(directory, { recursive: true });
try {
    await db.connect();
    await db.query("SET statement_timeout='8s';SET lock_timeout='500ms';SET timezone='UTC';SET datestyle='ISO,YMD';SET jit=off;SET work_mem='2MB';SET max_parallel_workers_per_gather=0");
    const capacity = async () => {
        const health = (await db.query('SELECT public.veo_storage_status() AS health')).rows[0].health;
        report.last_health = health;
        return health;
    };
    const client = createLocalArchiveClient(db, storage, statistics);
    report.result = await backfillArchiveGroups(client, runEventArchive, capacity, { groups, maxMs: 90000, gzipLevel });
    report.passed = true;
} catch (error) {
    report.passed = false;
    report.error_code = error.code || error.name;
    process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    report.finished_at = new Date().toISOString();
    const name = 'backfill-' + report.at.replace(/\D/g, '') + '.json';
    fs.writeFileSync(directory + '/' + name, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: report.passed, gzip_level: gzipLevel, result: report.result, statistics,
        error_code: report.error_code, vercel_invocations: 0, database_http_requests: 0, receipt: directory + '/' + name }));
}
