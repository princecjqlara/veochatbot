import fs from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { schemaMigrationPlan } from '../../../scripts/lib/database-migration-safety.mjs';

let db: PGlite, baselineChecks: number, originalProperties: unknown;
const active = '00000000-0000-4000-8000-000000000001', owner = '00000000-0000-4000-8000-000000000002';
const migration = () => schemaMigrationPlan().find(m => m.name === '202611240001_veo_access_read_efficiency.sql')!.sql;
const properties = async () => (await db.query(`SELECT oid,proowner,proacl,provolatile,prosecdef,proconfig FROM pg_proc WHERE oid='veo_access_context(uuid)'::regprocedure`)).rows[0];
const value = async (actor: string) => (await db.query<any>('SELECT veo_access_context($1) result', [actor])).rows[0].result;
const checks = async () => { const r = (await db.query<any>('SELECT last_value,is_called FROM suspension_checks')).rows[0];return r.is_called ? Number(r.last_value) : 0; };
async function isolated(work: () => Promise<void>) { await db.exec('BEGIN;ALTER SEQUENCE suspension_checks RESTART WITH 1');try { await work(); } finally { await db.exec('ROLLBACK'); } }

beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE identities(id uuid PRIMARY KEY,scope jsonb,suspension jsonb);
        INSERT INTO identities(id,scope) VALUES('${active}','{"role":"member","page_ids":["assigned"]}'),('${owner}','{"role":"owner","page_ids":["owner-page"]}');
        CREATE SEQUENCE suspension_checks;
        CREATE FUNCTION veo_member_suspension(p_actor uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$BEGIN
            PERFORM nextval('suspension_checks');RETURN (SELECT suspension FROM identities WHERE id=p_actor);END$$;
        CREATE FUNCTION veo_scope(p_actor uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
            SELECT CASE WHEN veo_member_suspension(p_actor) IS NULL THEN (SELECT scope FROM identities WHERE id=p_actor) END$$;`);
    const old = fs.readFileSync('supabase/migrations/202611170004_veo_member_discipline.sql', 'utf8').replace(/\r\n/g, '\n')
        .match(/CREATE FUNCTION veo_access_context\(p_actor uuid\)[\s\S]*?END \$\$;/)![0];
    await db.exec(old + `REVOKE ALL ON FUNCTION veo_access_context(uuid) FROM PUBLIC,anon,authenticated;
        GRANT EXECUTE ON FUNCTION veo_access_context(uuid) TO service_role;`);
    originalProperties = await properties();
    await value(active);baselineChecks = await checks();
    await db.exec(migration());
}, 30000);
afterAll(async () => { await db?.close(); });

it('returns the same active scope with one suspension lookup instead of two', () => isolated(async () => {
    expect(baselineChecks).toBe(2);
    expect(await value(active)).toEqual({ role: 'member', page_ids: ['assigned'] });
    expect(await checks()).toBe(1);
}));
it('reads a new suspension and a later revocation or lift from the canonical scope every time', () => isolated(async () => {
    await db.query('UPDATE identities SET suspension=$2::jsonb WHERE id=$1', [active, JSON.stringify({ reason: 'Review' })]);
    expect(await value(active)).toEqual({ user_id: active, suspension: { reason: 'Review' } });
    await db.query('UPDATE identities SET suspension=NULL,scope=NULL WHERE id=$1', [active]);
    expect(await value(active)).toBeNull();
    await db.query('UPDATE identities SET scope=$2::jsonb WHERE id=$1', [active, JSON.stringify({ role: 'member', page_ids: [] })]);
    expect(await value(active)).toEqual({ role: 'member', page_ids: [] });
}));
it('preserves different actors and denies unknown identities', () => isolated(async () => {
    expect(await value(owner)).toEqual({ role: 'owner', page_ids: ['owner-page'] });
    expect(await value('00000000-0000-4000-8000-000000000003')).toBeNull();
}));
it('continues to enforce the canonical permission function if it adds another denial', () => isolated(async () => {
    await db.exec(`CREATE OR REPLACE FUNCTION veo_scope(p_actor uuid) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$BEGIN RAISE EXCEPTION 'Access revoked' USING ERRCODE='42501';END$$;`);
    await expect(value(active)).rejects.toMatchObject({ code: '42501' });
}));
it('preserves security, function identity and settings, and applies idempotently', () => isolated(async () => {
    expect(await properties()).toEqual(originalProperties);
    await db.exec(migration());expect(await properties()).toEqual(originalProperties);
    const grants = (await db.query<any>(`SELECT has_function_privilege('anon','veo_access_context(uuid)','EXECUTE') anon,has_function_privilege('authenticated','veo_access_context(uuid)','EXECUTE') authenticated,has_function_privilege('service_role','veo_access_context(uuid)','EXECUTE') service`)).rows[0];
    expect(grants).toEqual({ anon: false, authenticated: false, service: true });
}));
