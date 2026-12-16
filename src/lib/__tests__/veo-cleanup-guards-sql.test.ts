import { afterAll, beforeAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

let db: PGlite;
const query = async (sql: string) => (await db.query<any>(sql)).rows;
beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`
        CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
        CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE app_private.veo_event_archives(archive_number int PRIMARY KEY,id uuid DEFAULT gen_random_uuid(),state text,object_path text,created_at timestamptz);
        CREATE TABLE app_private.veo_event_archive_keys(archive_number int);
        CREATE TABLE page_activity_history(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),action_type text,status text,created_at timestamptz,started_at timestamptz,completed_at timestamptz);
        CREATE TABLE chatbot_reply_events(inbound_message_id text PRIMARY KEY,status text,created_at timestamptz,updated_at timestamptz);
    `);
    for (const name of ['202612110003_veo_archive_artifact_cleanup','202612110004_veo_bounded_history_cleanup','202612150001_veo_cleanup_guards']) {
        await db.exec(readFileSync('supabase/migrations/' + name + '.sql', 'utf8'));
    }
}, 30000);
afterAll(async () => { await db?.close(); });

it('keeps cleanup private and rejects missing or excessive bounds', async () => {
    const grants = await query(`SELECT has_function_privilege('service_role',oid,'EXECUTE') AS allowed,
        has_function_privilege('anon',oid,'EXECUTE') OR has_function_privilege('authenticated',oid,'EXECUTE') AS exposed
        FROM pg_proc WHERE proname IN ('veo_event_archive_cleanup_candidates','veo_event_archive_cleanup_finalize','veo_cleanup_history')`);
    expect(grants).toEqual(Array(3).fill({ allowed: true, exposed: false }));
    for (const call of [
        'veo_event_archive_cleanup_candidates(p_limit=>NULL)', 'veo_event_archive_cleanup_candidates(p_limit=>129)',
        'veo_event_archive_cleanup_candidates(NULL)', 'veo_event_archive_cleanup_finalize(NULL)',
        'veo_cleanup_history(p_execute=>NULL)', 'veo_cleanup_history(p_batch_size=>NULL)',
        "veo_cleanup_history(p_reply_retention=>interval '29 days')", "veo_cleanup_history(p_activity_retention=>interval '10 days')"
    ]) await expect(query('SELECT * FROM ' + call)).rejects.toThrow(/Invalid/);
});

it('excludes referenced, committed, recent and staged manifests before any storage operation', async () => {
    await db.exec(`INSERT INTO app_private.veo_event_archives(archive_number,state,object_path,created_at)
        SELECT i, CASE WHEN i=1 THEN 'committed' WHEN i=2 THEN 'staged' ELSE 'aborted' END,
        'path-'||i, CASE WHEN i=3 THEN now() ELSE now()-interval '10 days' END FROM generate_series(1,5) i;
        INSERT INTO app_private.veo_event_archive_keys VALUES(4);`);
    expect(await query('SELECT object_path FROM veo_event_archive_cleanup_candidates()')).toEqual([{ object_path: 'path-5' }]);
    expect(await query('SELECT veo_event_archive_cleanup_finalize(array_agg(id)) AS n FROM app_private.veo_event_archives')).toEqual([{ n: 1 }]);
    expect(await query('SELECT object_path FROM veo_event_archive_cleanup_candidates()')).toEqual([]);
    expect((await query('SELECT id FROM app_private.veo_event_archives')).length).toBe(4);
});

it('defaults to dry run and preserves running work, newer updates and sensitive or unknown actions', async () => {
    await db.exec(`INSERT INTO page_activity_history(action_type,status,created_at,started_at,completed_at)
        SELECT action,status,now()-interval '400 days',now()-interval '400 days',finished FROM (VALUES
        ('bulk_tags_added','completed',NULL::timestamptz),('bulk_tags_removed','completed',NULL),
        ('bulk_tags_added','running',NULL),('bulk_tags_added','pending',NULL),('bulk_tags_added','completed',now()),
        ('permission_changed','completed',NULL),('unclassified','completed',NULL)) t(action,status,finished);
        INSERT INTO chatbot_reply_events SELECT id,status,now()-interval '95 days',changed FROM (VALUES
        ('a','sent',now()-interval '94 days'),('b','failed',now()-interval '94 days'),('c','processing',now()-interval '94 days'),('d','sent',now())) t(id,status,changed);`);
    const history = async (args: string) => (await query('SELECT veo_cleanup_history(' + args + ') result'))[0].result;
    expect(await history('')).toMatchObject({ dry_run: true, activity_candidates: 2, reply_candidates: 2, activity_deleted: 0, reply_deleted: 0 });
    expect(await history('true,p_batch_size=>1')).toMatchObject({ activity_deleted: 1, reply_deleted: 1 });
    expect(await history('true')).toMatchObject({ activity_deleted: 1, reply_deleted: 1 });
    expect(await history('true')).toMatchObject({ activity_deleted: 0, reply_deleted: 0 });
    expect(await query('SELECT inbound_message_id FROM chatbot_reply_events ORDER BY 1')).toEqual([{ inbound_message_id: 'c' },{ inbound_message_id: 'd' }]);
    expect((await query("SELECT * FROM page_activity_history WHERE status<>'completed' OR completed_at IS NOT NULL OR action_type IN ('permission_changed','unclassified')")).length).toBe(5);
});
