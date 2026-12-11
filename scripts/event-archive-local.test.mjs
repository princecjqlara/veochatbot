import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { createLocalArchiveClient, backfillArchiveGroups } from './lib/event-archive-local.mjs';
import { runEventArchive } from '../src/lib/veo-event-archive-worker.mjs';
import { restoreArchive } from '../src/lib/veo-event-archive-codec.mjs';

const healthy = { metrics_fresh: true, resource_metrics_fresh: true, resource_pressure: false,
    disk_available_bytes: 1073741824, resources: { memory_available_bytes: 134217728, load_1m: 0.2, load_5m: 0.2, cpu_count: 2 } };
const page = '00000000-0000-4000-8000-000000000001', tenant = '00000000-0000-4000-8000-000000000002';

test('local transport executes the actual archive SQL and verifies both complete copies before retiring a source', async () => {
    const db = await PGlite.create();
    try {
        await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
            CREATE SCHEMA app_private;CREATE SCHEMA storage;
            CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
            CREATE TABLE veo_tenants(id uuid PRIMARY KEY,launch_at timestamptz);
            CREATE TABLE pages(id uuid PRIMARY KEY,veo_tenant_id uuid,veo_enabled boolean);
            CREATE TABLE veo_accounts(user_id uuid PRIMARY KEY,tenant_id uuid,role text,active boolean);
            CREATE TABLE veo_contact_identity_sync(page_id uuid,last_checked_at timestamptz,last_error text);
            CREATE TABLE conversation_export_jobs(id uuid PRIMARY KEY,page_id uuid,status text);
            CREATE TABLE veo_event_inbox(event_key text PRIMARY KEY,page_id uuid NOT NULL REFERENCES pages(id),occurred_at timestamptz NOT NULL,
                payload jsonb NOT NULL,status text NOT NULL DEFAULT 'queued',attempts integer NOT NULL DEFAULT 0,lease_until timestamptz,last_error text,
                next_attempt_at timestamptz NOT NULL DEFAULT now(),received_at timestamptz NOT NULL DEFAULT now(),conversation_key text);
            CREATE TABLE storage.buckets(id text PRIMARY KEY,public boolean);
            CREATE TABLE storage.objects(id uuid PRIMARY KEY,bucket_id text,name text,metadata jsonb,version text,UNIQUE(bucket_id,name));
            INSERT INTO veo_tenants VALUES('${tenant}',now()-interval '30 days');
            INSERT INTO pages VALUES('${page}','${tenant}',true);
            INSERT INTO storage.buckets VALUES('veo-event-archives',false),('veo-event-archive-backups',false);
            CREATE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT '${JSON.stringify(healthy)}'::jsonb$$;
            CREATE FUNCTION veo_can_page(actor uuid,pg uuid) RETURNS boolean LANGUAGE sql AS $$SELECT false$$;
            CREATE FUNCTION veo_scope(actor uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT '{}'::jsonb$$;
            CREATE FUNCTION veo_dashboard(actor uuid,day date) RETURNS jsonb LANGUAGE sql AS $$SELECT jsonb_build_object('last_event_at',
                (SELECT max(occurred_at) FROM veo_event_inbox WHERE page_id=p.id)) FROM pages p LIMIT 1$$;
            SET timezone='UTC';SET datestyle='ISO,YMD';`);
        const collection = fs.readFileSync('supabase/migrations/202611130006_veo_automatic_contact_collection.sql', 'utf8')
            .replace(/\r\n/g, '\n').match(/CREATE FUNCTION veo_collection_status\(p_actor uuid\)[\s\S]*?END \$\$;/)[0];
        await db.exec(collection);
        await db.exec(fs.readFileSync('supabase/migrations/202611250001_veo_collection_health_read.sql', 'utf8'));
        await db.exec(fs.readFileSync('supabase/migrations/202612020002_veo_completed_event_archives.sql', 'utf8'));
        await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='test'");
        const key = '123:messaging:m_YWJj';
        await db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,received_at,payload,status)
            VALUES($1,$2,now()-interval '9 days',now()-interval '8 days','{}','done')`, [key, page]);
        const original = (await db.query('SELECT row_to_json(i)::text line FROM veo_event_inbox i')).rows[0].line;
        const objects = new Map();
        let rateLimitBackup = true;
        const storage = { storage: { from: bucket => ({
            async upload(name, bytes) {
                if (rateLimitBackup && bucket === 'veo-event-archive-backups') return { error: { statusCode: 429 } };
                const objectKey = bucket + '/' + name;
                if (objects.has(objectKey)) return { error: { statusCode: 409 } };
                objects.set(objectKey, Buffer.from(bytes));
                await db.query('INSERT INTO storage.objects VALUES(gen_random_uuid(),$1,$2,$3,gen_random_uuid()::text)',
                    [bucket, name, JSON.stringify({ size: bytes.length })]);
                return { data: { path: name } };
            },
            async download(name) {
                const bytes = objects.get(bucket + '/' + name);
                return bytes ? { data: { arrayBuffer: async () => Buffer.from(bytes) } }
                    : { error: { statusCode: 404, message: 'not found' } };
            },
        }) } };
        const statistics = {}, client = createLocalArchiveClient(db, storage, statistics);
        const first = await backfillArchiveGroups(client, runEventArchive, async () => healthy, { groups: 8 });
        assert.equal(first.stopped, 'deferred');
        assert.equal(first.groups.length, 1);
        assert.equal(first.archived_rows, 0);
        assert.equal(objects.size, 1);
        assert.equal((await db.query('SELECT row_to_json(i)::text line FROM veo_event_inbox i')).rows[0].line, original);
        assert.equal(statistics.storage_requests, 2);
        assert.equal(statistics.database_calls, 5); // begin, both buckets, next, prepare; no release/retry
        rateLimitBackup = false;
        await db.exec("UPDATE app_private.veo_event_archive_control SET lease_until=now()-interval '1 second'");
        const originalBytes = Buffer.from(objects.values().next().value);
        const resumed = await runEventArchive(client, { enabled: true, manual: true, maxBatches: 1, gzipLevel: 3 });
        assert.equal(resumed.archived_rows, 1);
        assert.equal(objects.size, 2);
        assert.equal((await db.query('SELECT count(*)::int n FROM veo_event_inbox')).rows[0].n, 0);
        const manifest = (await db.query("SELECT * FROM app_private.veo_event_archives WHERE state='committed'")).rows[0];
        for (const bytes of objects.values()) {
            assert(bytes.equals(originalBytes), 'A resumed archive must keep its original compressed bytes');
            assert.equal((await restoreArchive(bytes, { ...manifest, sha256: manifest.raw_sha256 })).records[0], original);
        }
        await db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,payload) VALUES($1,$2,now(),'{}')`, [key, page]);
        assert.equal((await db.query('SELECT count(*)::int n FROM veo_event_inbox')).rows[0].n, 0);
        const otherPage = '00000000-0000-4000-8000-000000000005';
        await db.query('INSERT INTO pages VALUES($1,$2,true)', [otherPage, tenant]);
        for (const [eventKey, eventPage] of [['123:messaging:m_ZA', page], ['456:messaging:m_ZQ', otherPage],
            ['456:messaging:m_Zg', otherPage], ['456:messaging:m_Zw', otherPage]]) {
            await db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,received_at,payload,status)
                VALUES($1,$2,now()-interval '9 days',now()-interval '8 days','{}','done')`, [eventKey, eventPage]);
        }
        const dense = await runEventArchive(client, { enabled: true, manual: true, maxBatches: 1 });
        assert.equal(dense.archived_rows, 3);
        assert.equal((await db.query('SELECT page_id FROM veo_event_inbox')).rows[0].page_id, page);
        await assert.rejects(client.rpc('untrusted_name', {}), /Unsupported/);
        await assert.rejects(client.rpc('veo_event_archive_begin', { unexpected: true }), /arguments/);
    } finally { await db.close(); }
});

test('a stale, busy or pressured host admits no worker, file request or retry', async () => {
    for (const health of [{ ...healthy, metrics_fresh: false }, { ...healthy, resource_pressure: true },
        { ...healthy, resources: { ...healthy.resources, memory_available_bytes: 0 } },
        { ...healthy, resources: { ...healthy.resources, load_1m: 3 } }]) {
        const result = await backfillArchiveGroups(null, () => { throw Error('Must not run'); }, async () => health, { groups: 8 });
        assert.equal(result.stopped, 'capacity');
        assert.equal(result.groups.length, 0);
    }
});

test('local level 3 preserves the batch/time limits and invalid levels issue no work', async () => {
    let calls = 0;
    const worker = async (_client, options) => {
        calls++;
        assert.equal(options.gzipLevel, 3);
        assert.equal(options.manual, true);
        assert.equal(options.maxBatches, 4);
        assert(options.maxMs > 0 && options.maxMs <= 20000);
        return { archived_rows: 250, batches: 1 };
    };
    const result = await backfillArchiveGroups(null, worker, async () => healthy, { groups: 1, gzipLevel: 3 });
    assert.equal(calls, 1);
    assert.equal(result.archived_rows, 250);
    await assert.rejects(backfillArchiveGroups(null, worker, async () => healthy, { gzipLevel: 6 }), /Supported archive gzip levels/);
    assert.equal(calls, 1);
});
