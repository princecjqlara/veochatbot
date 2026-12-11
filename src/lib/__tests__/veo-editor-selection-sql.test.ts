import { afterAll, beforeAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import { schemaMigrationPlan } from '../../../scripts/lib/database-migration-safety.mjs';

let db: PGlite;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const migration = () => schemaMigrationPlan().find(m => m.name === '202612010001_veo_editor_selection_capacity.sql')!.sql;
const value = async (sql: string) => (await db.query<any>('SELECT ' + sql + ' value')).rows[0].value;
const select = () => value(`veo_automatic_intake_tick('${id(1)}','2026-12-01T00:00:00Z')`);
const properties = () => db.query(`SELECT oid,proowner,proacl,provolatile,prosecdef,proconfig FROM pg_proc
 WHERE oid='veo_automatic_intake_tick(uuid,timestamptz)'::regprocedure`);
async function isolated(work: () => Promise<void>) {
    await db.exec('BEGIN');try { await work(); } finally { await db.exec('ROLLBACK'); }
}
async function compare(change = '') {
    let result: any;
    await isolated(async () => {
        if (change) await db.exec(change);
        const before = await select();await db.exec(migration());
        result = await select();expect(result).toEqual(before);
    });
    return result;
}
beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA app_private;
      CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
      CREATE TABLE users(id uuid PRIMARY KEY,is_active boolean);
      CREATE TABLE veo_accounts(user_id uuid PRIMARY KEY,active boolean,role text,tenant_id uuid,parent_id uuid);
      CREATE TABLE veo_teams(id uuid PRIMARY KEY,tenant_id uuid,manager_id uuid);
      CREATE TABLE veo_intake_readiness(user_id uuid PRIMARY KEY,status text,expires_at timestamptz,updated_at timestamptz);
      CREATE TABLE veo_telegram_memberships(user_id uuid,chat_id bigint,telegram_user_id bigint,verified_at timestamptz);
      CREATE TABLE veo_worker_mappings(user_id uuid,telegram_user_id bigint);
      CREATE TABLE veo_telegram_group_states(user_id uuid,chat_id bigint,observed_at timestamptz,payload jsonb);
      CREATE TABLE veo_telegram_groups(tenant_id uuid,chat_id bigint,active boolean,intake_enabled boolean);
      CREATE TABLE veo_client_offers(contact_id uuid,offered_to uuid,status text,expires_at timestamptz);
      CREATE TABLE veo_intake_dispatch_attempts(dispatch_id uuid,user_id uuid,created_at timestamptz);
      CREATE TABLE policy(wait_anchor text,wait_minutes integer);
      CREATE TABLE permissions(user_id uuid,page_allowed boolean,group_allowed boolean,suspended boolean);
      CREATE FUNCTION veo_can_page(p_user uuid,p_page uuid) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT page_allowed FROM permissions WHERE user_id=p_user$$;
      CREATE FUNCTION veo_staff_can_telegram_group(p_user uuid,p_chat bigint) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT group_allowed FROM permissions WHERE user_id=p_user$$;
      CREATE FUNCTION veo_telegram_destination(p_team uuid,p_page uuid,p_user uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$SELECT jsonb_build_object('chat_id',-100)$$;
      CREATE SEQUENCE permission_checks;
      CREATE FUNCTION veo_member_suspension(p_user uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$BEGIN
        PERFORM nextval('permission_checks');RETURN (SELECT CASE WHEN suspended THEN '{}'::jsonb END FROM permissions WHERE user_id=p_user);END$$;
      INSERT INTO veo_teams VALUES('${id(10)}','${id(1)}','${id(100)}');
      INSERT INTO veo_telegram_groups VALUES('${id(1)}',-100,true,true);
      INSERT INTO policy VALUES('inquiry',60);`);
    for (let n = 100; n < 120; n++) await db.exec(`
      INSERT INTO users VALUES('${id(n)}',true);
      INSERT INTO permissions VALUES('${id(n)}',true,true,false);
      INSERT INTO veo_accounts VALUES('${id(n)}',true,'${n === 100 ? 'manager' : 'member'}','${id(1)}','${id(100)}');
      INSERT INTO veo_intake_readiness VALUES('${id(n)}','busy','2026-12-02','2026-11-30T20:00:00Z');
      INSERT INTO veo_telegram_memberships VALUES('${id(n)}',-100,${n},'2026-11-30T23:59:00Z');
      INSERT INTO veo_worker_mappings VALUES('${id(n)}',${n});`);
    const source = fs.readFileSync('supabase/migrations/202611080008_veo_automatic_editor_dispatch.sql', 'utf8').replace(/\r\n/g, '\n');
    const canonical = source.match(/CREATE FUNCTION veo_dispatch_editor_allowed\([\s\S]*?\$\$;/)![0];
    const selection = source.match(/SELECT a.user_id INTO worker FROM[\s\S]*? LIMIT 1;/)![0];
    await db.exec(canonical.replace('CREATE FUNCTION veo_dispatch_editor_allowed(', 'CREATE FUNCTION veo_dispatch_editor_allowed_before_discipline('));
    await db.exec(`CREATE FUNCTION veo_dispatch_editor_allowed(p_user uuid,p_team uuid,p_page uuid,p_chat bigint,p_now timestamptz)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
      SELECT veo_member_suspension(p_user) IS NULL AND veo_dispatch_editor_allowed_before_discipline(p_user,p_team,p_page,p_chat,p_now)$$;
      CREATE FUNCTION veo_automatic_intake_tick(p_tenant uuid,p_now timestamptz DEFAULT clock_timestamp()) RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET jit=off SET statement_timeout='8s' AS $$
      DECLARE d record;policy record;worker uuid;BEGIN
      SELECT '${id(10)}'::uuid team_id,'${id(20)}'::uuid page_id,-100::bigint chat_id,'${id(30)}'::uuid id INTO d;
      SELECT * INTO policy FROM public.policy;${selection}
      RETURN jsonb_build_object('worker',worker);END$$;
      REVOKE ALL ON FUNCTION veo_automatic_intake_tick(uuid,timestamptz) FROM PUBLIC,anon,authenticated;
      GRANT EXECUTE ON FUNCTION veo_automatic_intake_tick(uuid,timestamptz) TO service_role;`);
}, 30000);
afterAll(async () => { await db?.close(); });

it('preserves Ready manager and member selection and an empty selection', async () => {
    expect(await compare()).toEqual({ worker: null });
    for (const n of [100, 101]) expect(await compare(`UPDATE veo_intake_readiness SET status='ready' WHERE user_id='${id(n)}'`)).toEqual({ worker: id(n) });
});
it.each([
    `UPDATE veo_accounts SET active=false`,
    `UPDATE veo_accounts SET role='owner'`,
    `UPDATE veo_accounts SET tenant_id='${id(2)}'`,
    `UPDATE veo_teams SET manager_id='${id(999)}'`,
    `UPDATE users SET is_active=false`,
    `UPDATE permissions SET page_allowed=false`,
    `UPDATE permissions SET group_allowed=false`,
    `UPDATE permissions SET suspended=true`,
    `UPDATE veo_intake_readiness SET expires_at='2026-12-01'`,
    `UPDATE veo_telegram_memberships SET verified_at='2026-11-30T23:00:00Z'`,
    `UPDATE veo_worker_mappings SET telegram_user_id=999`,
    `UPDATE veo_telegram_groups SET active=false`,
    `UPDATE veo_telegram_groups SET intake_enabled=false`,
    `INSERT INTO veo_telegram_group_states VALUES('${id(101)}',-100,'2026-11-30T23:59:00Z','{"membership_confirmed":true,"is_bot":true,"membership":"member"}')`,
    `INSERT INTO veo_client_offers VALUES('${id(50)}','${id(101)}','pending','2026-12-02')`,
    `INSERT INTO veo_intake_dispatch_attempts VALUES('${id(30)}','${id(101)}','2026-11-30T21:00:00Z')`,
    `UPDATE policy SET wait_anchor='ready';UPDATE veo_intake_readiness SET updated_at='2026-11-30T23:30:00Z'`
])('retains denial and wait conditions: %s', async change => {
    expect(await compare(`UPDATE veo_intake_readiness SET status='ready' WHERE user_id='${id(101)}';${change}`)).toEqual({ worker: null });
});
it('retains fair turns and ignores expired offers and attempts before a fresh Ready', async () => {
    expect(await compare(`UPDATE veo_intake_readiness SET status='ready';
      INSERT INTO veo_intake_dispatch_attempts VALUES('${id(99)}','${id(100)}','2026-11-29');
      INSERT INTO veo_client_offers VALUES('${id(50)}','${id(101)}','pending','2026-11-30');
      INSERT INTO veo_intake_dispatch_attempts VALUES('${id(30)}','${id(102)}','2026-11-29');`)).toEqual({ worker: id(101) });
});
it('avoids full permission checks when no one is Ready', () => isolated(async () => {
    await db.exec('ALTER SEQUENCE permission_checks RESTART WITH 1');await select();
    expect(await value('(SELECT is_called FROM permission_checks)')).toBe(true);
    await db.exec(migration());await db.exec('ALTER SEQUENCE permission_checks RESTART WITH 1');await select();
    expect(await value('(SELECT is_called FROM permission_checks)')).toBe(false);
}));
it('preserves function identity, permissions and settings and applies idempotently', () => isolated(async () => {
    const before = await properties();await db.exec(migration());expect(await properties()).toEqual(before);
    await db.exec(migration());expect(await properties()).toEqual(before);
}));
it('rejects changed canonical eligibility rather than applying stale preconditions', () => isolated(async () => {
    await db.exec(`CREATE OR REPLACE FUNCTION veo_dispatch_editor_allowed_before_discipline(p_user uuid,p_team uuid,p_page uuid,p_chat bigint,p_now timestamptz)
      RETURNS boolean LANGUAGE sql AS $$SELECT true$$`);
    await expect(db.exec(migration())).rejects.toThrow(/eligibility changed/);
}));
