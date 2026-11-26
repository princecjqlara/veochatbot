import { afterAll, beforeAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';

let db: PGlite;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const owner = id(1), member = id(2), revoked = id(3), pages = [id(10), id(11), id(12)];
const migration = () => fs.readFileSync('supabase/migrations/202611250001_veo_collection_health_read.sql', 'utf8');
const read = async (actor: string) => ((await db.query<any>('SELECT veo_collection_status($1) value', [actor])).rows[0].value as any[]).sort((a, b) => a.page_id.localeCompare(b.page_id));
const properties = async () => (await db.query(`SELECT oid,proowner,proacl,provolatile,prosecdef,proconfig FROM pg_proc WHERE oid='veo_collection_status(uuid)'::regprocedure`)).rows[0];
let before: any, expected: any[];
beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE actors(id uuid PRIMARY KEY,scope jsonb);
        CREATE TABLE pages(id uuid PRIMARY KEY);
        CREATE TABLE veo_contact_identity_sync(page_id uuid,last_checked_at timestamptz,last_error text);
        CREATE TABLE veo_event_inbox(page_id uuid,received_at timestamptz,status text,last_error text);
        CREATE FUNCTION veo_scope(p_actor uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$SELECT scope FROM actors WHERE id=p_actor$$;
        INSERT INTO pages VALUES('${pages[0]}'),('${pages[1]}'),('${pages[2]}');
        INSERT INTO actors VALUES('${owner}','{"launch_at":"2026-11-09","page_ids":["${pages[0]}","${pages[1]}","${pages[2]}"]}'),
          ('${member}','{"launch_at":"2026-11-09","page_ids":["${pages[0]}"]}'),('${revoked}',NULL);
        INSERT INTO veo_event_inbox VALUES('${pages[0]}','2026-11-20T01:00:00Z','done','previous error'),
          ('${pages[0]}','2026-11-20T02:00:00Z','queued',NULL),('${pages[0]}','2026-11-20T03:00:00Z','processing','retry'),
          ('${pages[2]}','2026-11-21T01:00:00Z','queued','other Page error');
        INSERT INTO veo_contact_identity_sync VALUES('${pages[0]}','2026-11-20T04:00:00Z','Identity retry');`);
    const old = fs.readFileSync('supabase/migrations/202611130006_veo_automatic_contact_collection.sql', 'utf8').replace(/\r\n/g, '\n')
        .match(/CREATE FUNCTION veo_collection_status\(p_actor uuid\)[\s\S]*?END \$\$;/)![0];
    await db.exec(old + 'REVOKE ALL ON FUNCTION veo_collection_status(uuid) FROM PUBLIC,anon,authenticated;GRANT EXECUTE ON FUNCTION veo_collection_status(uuid) TO service_role;');
    before = await properties();expected = await read(owner);
    await db.exec(migration());
}, 30000);
afterAll(async () => { await db?.close(); });
it('preserves all counters, dates, identity errors and empty Page rows', async () => {
    expect(await read(owner)).toEqual(expected);
    expect((await read(owner))[0]).toMatchObject({ pending: 2, errors: 1, identity_sync_error: 'Identity retry' });
    expect((await read(owner))[1]).toMatchObject({ pending: 0, errors: 0, last_event_at: null, oldest_pending_at: null });
});
it('keeps another Page and its errors outside a member scope', async () => {
    expect(await read(member)).toEqual(expected.filter(p => p.page_id === pages[0]));
});
it('checks revocations and launch access on every request', async () => {
    await expect(read(revoked)).rejects.toMatchObject({ code: '42501' });
    await db.query('UPDATE actors SET scope=$2 WHERE id=$1', [member, JSON.stringify({ page_ids: [pages[0]] })]);
    await expect(read(member)).rejects.toMatchObject({ code: '42501' });
    await db.query('UPDATE actors SET scope=$2 WHERE id=$1', [member, JSON.stringify({ launch_at: '2026-11-09', page_ids: [] })]);
    expect(await read(member)).toEqual([]);
});
it('preserves function authority and settings and applies idempotently', async () => {
    expect(await properties()).toEqual(before);await db.exec(migration());expect(await properties()).toEqual(before);
    expect((await db.query(`SELECT has_function_privilege('anon','veo_collection_status(uuid)','EXECUTE') anon,has_function_privilege('authenticated','veo_collection_status(uuid)','EXECUTE') authenticated,has_function_privilege('service_role','veo_collection_status(uuid)','EXECUTE') service`)).rows[0]).toEqual({ anon: false, authenticated: false, service: true });
});
