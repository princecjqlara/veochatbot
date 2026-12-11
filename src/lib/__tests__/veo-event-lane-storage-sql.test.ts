import { afterAll, beforeAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import { schemaMigrationPlan } from '../../../scripts/lib/database-migration-safety.mjs';
import { retiredLaneCleanupSql } from '../../../scripts/lib/completed-event-lane-cleanup.mjs';

let db: PGlite;
const page = '00000000-0000-4000-8000-000000000001', otherPage = '00000000-0000-4000-8000-000000000002';
const migration = () => schemaMigrationPlan().find(m => m.name === '202612020001_veo_completed_event_lane_storage.sql')!.sql;
const event = (person: string, options: { echo?: boolean; standby?: boolean } = {}) => ({ object: 'page', entry: [{ id: 'fb-page',
    [options.standby ? 'standby' : 'messaging']: [{ sender: { id: options.echo ? 'fb-page' : person }, recipient: { id: options.echo ? person : 'fb-page' },
        message: { mid: 'message-' + person + (options.echo ? '-echo' : ''), text: 'A real message', is_echo: !!options.echo } }] }] });
const value = async (sql: string, args: unknown[] = []) => (await db.query<any>('SELECT (SELECT ' + sql + ') value', args)).rows[0].value;
async function insert(key: string, payload: unknown, status = 'queued', target = page) {
    return db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,payload,status,received_at)
        VALUES($1,$2,'2026-12-01', $3,$4,'2026-12-01') RETURNING *`, [key, target, JSON.stringify(payload), status]);
}
async function isolated(work: () => Promise<void>) { await db.exec('BEGIN');try { await work(); } finally { await db.exec('ROLLBACK'); } }
const rows = () => db.query<any>('SELECT to_jsonb(i) value FROM veo_event_inbox i ORDER BY event_key');
beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA app_private;CREATE SCHEMA extensions;
      CREATE FUNCTION extensions.digest(source text,algorithm text) RETURNS bytea LANGUAGE sql IMMUTABLE AS $$SELECT sha256(convert_to(source,'UTF8'))$$;
      CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
      CREATE TABLE veo_tenants(id uuid PRIMARY KEY,launch_at timestamptz);
      CREATE TABLE pages(id uuid PRIMARY KEY,veo_enabled boolean,veo_tenant_id uuid);
      CREATE TABLE contacts(id uuid PRIMARY KEY,page_id uuid,psid text);
      CREATE TABLE outbound_message_events(page_id uuid,contact_id uuid,message_id text,sent_at timestamptz);
      INSERT INTO veo_tenants VALUES('${page}','2026-11-01');
      INSERT INTO pages VALUES('${page}',true,'${page}'),('${otherPage}',true,'${page}');
      CREATE TABLE veo_event_inbox(event_key text PRIMARY KEY,page_id uuid NOT NULL REFERENCES pages(id),occurred_at timestamptz NOT NULL,
        payload jsonb NOT NULL,status text NOT NULL DEFAULT 'queued' CHECK(status IN('queued','processing','done')),attempts integer NOT NULL DEFAULT 0,
        lease_until timestamptz,last_error text,next_attempt_at timestamptz NOT NULL DEFAULT now(),received_at timestamptz NOT NULL DEFAULT now());
      CREATE FUNCTION veo_claim_events(integer) RETURNS SETOF veo_event_inbox LANGUAGE sql AS $$SELECT * FROM veo_event_inbox WHERE false$$;
      ALTER TABLE veo_event_inbox ENABLE ROW LEVEL SECURITY;
      GRANT ALL ON veo_event_inbox TO service_role;CREATE POLICY service_events ON veo_event_inbox TO service_role USING(true) WITH CHECK(true);`);
    for (const file of ['202611050019_veo_conversation_event_leases.sql', '202611130007_veo_prioritize_inbound_conversations.sql', '202611050026_veo_calendar_message_metadata.sql']) {
        await db.exec(fs.readFileSync('supabase/migrations/' + file, 'utf8'));
    }
    await db.exec(`CREATE TABLE demographic_calls(event_key text);
      CREATE FUNCTION demographic_probe() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN INSERT INTO demographic_calls VALUES(NEW.event_key);RETURN NEW;END$$;
      CREATE TRIGGER demographic_probe AFTER UPDATE OF status ON veo_event_inbox FOR EACH ROW
        WHEN(NEW.status='done' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION demographic_probe();`);
}, 30000);
afterAll(async () => { await db?.close(); });

it('changes no existing rows, table file, indexes, claims, capture triggers or access policies during installation', () => isolated(async () => {
    await insert('old-done', event('client'), 'done');await insert('pending', event('pending'));
    const before = await rows(), file = await value(`relfilenode FROM pg_class WHERE oid='veo_event_inbox'::regclass`);
    const authority = () => db.query(`SELECT relowner,relacl,relrowsecurity FROM pg_class WHERE oid='veo_event_inbox'::regclass`);
    const indexes = () => db.query(`SELECT indexrelid,indisvalid,indisready,pg_get_indexdef(indexrelid) definition FROM pg_index WHERE indrelid='veo_event_inbox'::regclass ORDER BY indexrelid`);
    const definitions = () => db.query(`SELECT proname,prosrc,proacl,proconfig FROM pg_proc WHERE oid IN('veo_claim_events(integer)'::regprocedure,'veo_calendar_capture_message(uuid,timestamptz,jsonb)'::regprocedure) ORDER BY oid`);
    const originalAuthority = await authority(), originalIndexes = await indexes(), originalFunctions = await definitions();
    await db.exec(migration());
    expect(await rows()).toEqual(before);expect(await authority()).toEqual(originalAuthority);expect(await indexes()).toEqual(originalIndexes);expect(await definitions()).toEqual(originalFunctions);
    expect(await value(`relfilenode FROM pg_class WHERE oid='veo_event_inbox'::regclass`)).toBe(file);
    await db.exec(migration());expect(await rows()).toEqual(before);
}));
it.each([{ echo: false, standby: false }, { echo: true, standby: false }, { echo: false, standby: true }, { echo: true, standby: true }])('preserves the original pending lane: %s', options => isolated(async () => {
    const payload = event('same-client', options);
    const old = (await insert('old', payload)).rows[0] as any;
    await db.exec(migration());const current = (await insert('new', payload)).rows[0] as any;
    expect(current.conversation_key).toBe(old.conversation_key);
    const separate = (await insert('other-page', payload, 'queued', otherPage)).rows[0] as any;
    expect(separate.conversation_key).not.toBe(current.conversation_key);
}));
it('preserves canonical anonymous fallback and recomputes pending lanes after edits or retries', () => isolated(async () => {
    const original = (await insert('anonymous', {})).rows[0] as any;await db.exec(migration());
    await db.query("UPDATE veo_event_inbox SET conversation_key='forged' WHERE event_key='anonymous'");
    expect(await value("conversation_key FROM veo_event_inbox WHERE event_key='anonymous'")).toBe(original.conversation_key);
    await db.query("UPDATE veo_event_inbox SET payload=$1 WHERE event_key='anonymous'", [JSON.stringify(event('real-client'))]);
    expect(await value("conversation_key FROM veo_event_inbox WHERE event_key='anonymous'")).toBe(page + ':real-client');
    await db.exec("UPDATE veo_event_inbox SET status='done' WHERE event_key='anonymous'");
    expect(await value("conversation_key FROM veo_event_inbox WHERE event_key='anonymous'")).toBeNull();
    await db.exec("UPDATE veo_event_inbox SET status='queued' WHERE event_key='anonymous'");
    expect(await value("conversation_key FROM veo_event_inbox WHERE event_key='anonymous'")).toBe(page + ':real-client');
}));
it('removes only redundant completed lanes without changing messages, keys, timestamps, attempts, calendar or demographic work', () => isolated(async () => {
    await insert('done-with-message', event('client'), 'done');await insert('done-retired', {}, 'done');await insert('still-pending', event('other'));
    const before = (await rows()).rows.map(row => row.value), calendar = await db.query('SELECT * FROM veo_calendar_messages ORDER BY page_id,message_id');
    await db.exec(migration());
    await db.exec("UPDATE veo_event_inbox SET conversation_key=NULL WHERE status='done' AND conversation_key IS NOT NULL");
    const after = (await rows()).rows.map(row => row.value);
    for (let n = 0; n < before.length; n++) {
        const { conversation_key: oldLane, ...old } = before[n], { conversation_key: newLane, ...current } = after[n];
        expect(current).toEqual(old);expect(newLane).toBe(old.status === 'done' ? null : oldLane);
    }
    expect(await db.query('SELECT * FROM veo_calendar_messages ORDER BY page_id,message_id')).toEqual(calendar);
    expect(await value('count(*)::int FROM demographic_calls')).toBe(0);
    await expect(insert('done-retired', {})).rejects.toThrow(/duplicate key/);
}));
it('keeps same-client ordering, different-client parallelism and expired-lease retry behavior after a completion', () => isolated(async () => {
    await insert('a-inbound', event('client-a'));await insert('b-echo', event('client-a', { echo: true }));await insert('c-standby', event('client-a', { standby: true }));await insert('d-other', event('client-b'));
    await db.exec(migration());
    const claim = () => db.query<any>('SELECT * FROM veo_claim_events(20)');
    expect((await claim()).rows.map(row => row.event_key).sort()).toEqual(['a-inbound', 'd-other']);
    expect((await claim()).rows).toHaveLength(0);
    await db.exec("UPDATE veo_event_inbox SET status='done' WHERE event_key='a-inbound'");
    expect(await value("conversation_key FROM veo_event_inbox WHERE event_key='a-inbound'")).toBeNull();
    expect((await claim()).rows.map(row => row.event_key)).toEqual(['b-echo']);
    await db.exec("UPDATE veo_event_inbox SET lease_until=now()-interval '1 second' WHERE event_key='b-echo'");
    expect((await claim()).rows[0]).toMatchObject({ event_key: 'b-echo', attempts: 2, conversation_key: page + ':client-a' });
    expect(await value('count(*)::int FROM demographic_calls')).toBe(1);
}));
it('limits historical cleanup to already-retired completed payloads and leaves current messages and pending work untouched', () => isolated(async () => {
    await insert('retired', {}, 'done');await insert('current-message', event('client'), 'done');await insert('pending-empty', {});
    const before = (await rows()).rows.map(row => row.value);
    await db.exec(migration());
    const cleaned = await db.query(`UPDATE veo_event_inbox SET conversation_key=NULL
      WHERE status='done' AND payload='{}'::jsonb AND conversation_key IS NOT NULL RETURNING event_key`);
    expect(cleaned.rows).toEqual([{ event_key: 'retired' }]);
    const after = (await rows()).rows.map(row => row.value);
    for (let n = 0; n < before.length; n++) expect(after[n]).toEqual(before[n].event_key === 'retired' ? { ...before[n], conversation_key: null } : before[n]);
    expect(await value('count(*)::int FROM demographic_calls')).toBe(0);
}));
it('keeps service writes working and prevents direct forged lanes or broader user access', () => isolated(async () => {
    await db.exec(migration());
    await db.exec('SET LOCAL ROLE service_role');await insert('service-inbound', event('client'));
    await db.exec("UPDATE veo_event_inbox SET conversation_key='fake' WHERE event_key='service-inbound'");
    expect(await value("conversation_key FROM veo_event_inbox WHERE event_key='service-inbound'")).toBe(page + ':client');
    await db.exec('RESET ROLE');
    for (const role of ['anon', 'authenticated']) {
        expect(await value(`has_table_privilege('${role}','veo_event_inbox','SELECT')`)).toBe(false);
        expect(await value(`has_function_privilege('${role}','app_private.veo_event_conversation_lane()','EXECUTE')`)).toBe(false);
    }
}));
it('cleans bounded physical ranges exactly once with SHA-256 preservation and retains all message identities', () => isolated(async () => {
    await db.exec(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,payload,status)
      SELECT repeat('message-key-',10)||n::text,'${page}',now(),'{}','done' FROM generate_series(1,1000) n`);
    await insert('current-message', event('client'), 'done');await insert('pending-empty', {});
    const before = (await rows()).rows.map(row => row.value);
    const pages = await value(`ceil(pg_relation_size('veo_event_inbox')::numeric/current_setting('block_size')::int)::int`);
    await db.exec(migration());let normalized = 0, bytes = 0;
    for (let block = 0; block < pages; block += 16) {
        for (let attempt = 0; ; attempt++) {
            expect(attempt).toBeLessThan(100);
            const result = (await db.query<any>(retiredLaneCleanupSql, [`(${block},0)`, `(${Math.min(block + 16, pages)},0)`, 17])).rows[0];
            expect(result.preserved).toBe(true);expect(result.normalized).toBeLessThanOrEqual(17);
            normalized += result.normalized;bytes += Number(result.routing_bytes_removed);
            if (!result.normalized) break;
        }
    }
    expect(normalized).toBe(1000);expect(bytes).toBeGreaterThan(100000);
    const after = (await rows()).rows.map(row => row.value);
    expect(after).toHaveLength(before.length);
    for (let n = 0; n < before.length; n++) expect(after[n]).toEqual(before[n].status === 'done' && JSON.stringify(before[n].payload) === '{}'
        ? { ...before[n], conversation_key: null } : before[n]);
    expect(await value('count(*)::int FROM demographic_calls')).toBe(0);
}));
it('refuses an unexpected original generated expression', () => isolated(async () => {
    await db.exec(`ALTER TABLE veo_event_inbox ALTER COLUMN conversation_key SET EXPRESSION AS (event_key)`);
    await expect(db.exec(migration())).rejects.toThrow(/Unexpected conversation lane expression/);
}));
