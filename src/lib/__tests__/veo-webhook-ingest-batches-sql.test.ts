import { afterAll, beforeAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

let db: PGlite;
const page = '00000000-0000-4000-8000-000000000001';
const tenant = '00000000-0000-4000-8000-000000000002';
const event = (key: string, payload: object = {}, fbPage = '111', at = '2026-12-01T00:00:00Z') => ({ p_fb_page: fbPage, p_key: key, p_at: at, p_payload: payload });
const ingest = async (events: unknown) => (await db.query<any>('SELECT veo_ingest_events($1) result', [JSON.stringify(events)])).rows[0].result;
const count = async (table: string) => Number((await db.query<any>(`SELECT count(*) n FROM ${table}`)).rows[0].n);
async function isolated(work: () => Promise<void>) {
    await db.exec('BEGIN');
    try { await work(); } finally { await db.exec('ROLLBACK'); }
}
beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA app_private;
      CREATE TABLE veo_tenants(id uuid PRIMARY KEY,launch_at timestamptz);
      CREATE TABLE pages(id uuid PRIMARY KEY,fb_page_id text,veo_tenant_id uuid,veo_enabled boolean);
      CREATE TABLE veo_event_inbox(event_key text PRIMARY KEY,page_id uuid,occurred_at timestamptz,payload jsonb);
      CREATE TABLE capture_calls(page_id uuid,payload jsonb);
      CREATE TABLE app_private.veo_event_archives(archive_number integer PRIMARY KEY,page_id uuid,state text);
      CREATE TABLE app_private.veo_event_archive_keys(event_key bytea PRIMARY KEY,archive_number integer);
      INSERT INTO veo_tenants VALUES('${tenant}','2026-11-01');
      INSERT INTO pages VALUES('${page}','111','${tenant}',true);
      CREATE FUNCTION veo_capture_inbound_contact(pg uuid,at timestamptz,payload jsonb) RETURNS void LANGUAGE plpgsql AS $$
       BEGIN IF payload->>'fail'='true' THEN RAISE EXCEPTION 'Fixture capture failed';END IF;
       INSERT INTO capture_calls VALUES(pg,payload);END$$;`);
    const codec = readFileSync('supabase/migrations/202612020002_veo_completed_event_archives.sql', 'utf8').replace(/\r\n/g, '\n')
        .match(/CREATE FUNCTION app_private\.veo_archive_key\(p_key text\)[\s\S]*?END \$\$;/)![0];
    await db.exec(codec);
    await db.exec(readFileSync('supabase/migrations/202612030001_veo_webhook_ingest_batches.sql', 'utf8'));
}, 30000);
afterAll(async () => { await db?.close(); });

it('accepts a retry without repeating contact writes, preserving the first accepted payload', async () => isolated(async () => {
    const key = '111:messaging:m_first';
    expect(await ingest([event(key, { text: 'original' }), event(key, { text: 'retry' })])).toEqual({ accepted: 2, ignored: 0 });
    expect(await count('capture_calls')).toBe(1);
    expect(await count('veo_event_inbox')).toBe(1);
    expect((await db.query<any>('SELECT payload FROM veo_event_inbox')).rows[0].payload).toEqual({ text: 'original' });
}));
it('recognizes an archived exact identity without recapturing the contact or resurrecting its queue row', async () => isolated(async () => {
    const key = '111:messaging:m_archived';
    await db.query("INSERT INTO app_private.veo_event_archives VALUES(1,$1,'committed')", [page]);
    await db.query('INSERT INTO app_private.veo_event_archive_keys VALUES(app_private.veo_archive_key($1),1)', [key]);
    expect(await ingest([event(key, { text: 'redelivered' })])).toEqual({ accepted: 1, ignored: 0 });
    expect(await count('capture_calls')).toBe(0);
    expect(await count('veo_event_inbox')).toBe(0);
}));
it('retains Page scope and the launch cutoff for mixed batches', async () => isolated(async () => {
    expect(await ingest([event('111:messaging:m_valid'), event('other:messaging:m_other', {}, 'other'), event('111:messaging:m_old', {}, '111', '2026-10-01')]))
        .toEqual({ accepted: 1, ignored: 2 });
    expect(await count('capture_calls')).toBe(1);
}));
it('rolls back the entire chunk when a later event cannot be persisted', async () => {
    await expect(ingest([event('111:messaging:m_a'), event('111:messaging:m_b', { fail: true })])).rejects.toThrow('Fixture capture failed');
    expect(await count('capture_calls')).toBe(0);
    expect(await count('veo_event_inbox')).toBe(0);
});
it('preserves source capture order while acquiring event locks in a consistent order', async () => isolated(async () => {
    await ingest([event('111:messaging:m_z', { sequence: 1 }), event('111:messaging:m_a', { sequence: 2 })]);
    expect((await db.query<any>('SELECT payload FROM capture_calls ORDER BY ctid')).rows.map(row => row.payload.sequence)).toEqual([1, 2]);
}));
it('bounds database work and rejects malformed entries atomically', async () => {
    await expect(ingest(Array.from({ length: 51 }, (_, i) => event(`111:messaging:${i}`)))).rejects.toThrow('at most fifty');
    await expect(ingest({})).rejects.toThrow('at most fifty');
    await expect(ingest([event('111:messaging:m_a'), {}])).rejects.toThrow('Invalid webhook event');
    expect(await count('veo_event_inbox')).toBe(0);
});
it('restricts both ingestion entrypoints to the server role', async () => {
    for (const role of ['anon', 'authenticated']) {
        const result = (await db.query<any>(`SELECT has_function_privilege($1,'veo_ingest_events(jsonb)','EXECUTE') batch,
          has_function_privilege($1,'veo_ingest_event(text,text,timestamptz,jsonb)','EXECUTE') single`, [role])).rows[0];
        expect(result).toEqual({ batch: false, single: false });
    }
    expect((await db.query<any>("SELECT has_function_privilege('service_role','veo_ingest_events(jsonb)','EXECUTE') allowed")).rows[0].allowed).toBe(true);
});
