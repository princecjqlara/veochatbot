import { afterAll, beforeAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';

let db: PGlite;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const migration = () => fs.readFileSync('supabase/migrations/202611250002_veo_editor_routing_read.sql', 'utf8');
const originalQuery = 'EXISTS(SELECT 1 FROM veo_accounts w WHERE veo_dispatch_editor_allowed(w.user_id,t.id,inquiry.page_id,l.chat_id,p_now)) DESC,';
let before: any;
const properties = async () => (await db.query(`SELECT oid,proowner,proacl,provolatile,prosecdef,proconfig FROM pg_proc WHERE oid='veo_automatic_intake_tick(uuid,timestamptz)'::regprocedure`)).rows[0];
const route = async () => (await db.query<any>('SELECT veo_automatic_intake_tick($1,$2) value', [id(1), '2026-11-25T00:00:00Z'])).rows[0].value;
async function compare(change = '') {
    await db.exec('BEGIN');
    try {
        if (change) await db.exec(change);
        const old = await route();
        await db.exec(migration().replace(/^BEGIN;|^COMMIT;/gm, ''));
        const current = await route();expect(current).toEqual(old);
        return current;
    } finally { await db.exec('ROLLBACK'); }
}
beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE users(id uuid PRIMARY KEY,is_active boolean);
        CREATE TABLE veo_accounts(user_id uuid PRIMARY KEY,active boolean,role text,tenant_id uuid,parent_id uuid);
        CREATE TABLE veo_teams(id uuid PRIMARY KEY,tenant_id uuid,manager_id uuid);
        CREATE TABLE veo_intake_readiness(user_id uuid PRIMARY KEY,status text,expires_at timestamptz);
        CREATE TABLE veo_telegram_memberships(user_id uuid,chat_id bigint,telegram_user_id bigint,verified_at timestamptz);
        CREATE TABLE veo_worker_mappings(user_id uuid,telegram_user_id bigint);
        CREATE TABLE veo_telegram_group_states(user_id uuid,chat_id bigint,observed_at timestamptz,payload jsonb);
        CREATE TABLE veo_telegram_groups(tenant_id uuid,chat_id bigint,active boolean,intake_enabled boolean);
        CREATE TABLE veo_intake_dispatch(team_id uuid,created_at timestamptz);
        CREATE TABLE permissions(user_id uuid,allowed boolean,suspended boolean);
        CREATE FUNCTION veo_can_page(p_user uuid,p_page uuid) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT allowed FROM permissions WHERE user_id=p_user$$;
        CREATE FUNCTION veo_staff_can_telegram_group(p_user uuid,p_chat bigint) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT allowed FROM permissions WHERE user_id=p_user$$;
        CREATE FUNCTION veo_telegram_destination(p_team uuid,p_page uuid,p_user uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$SELECT jsonb_build_object('chat_id',-100)$$;
        CREATE SEQUENCE permission_checks;
        CREATE FUNCTION veo_member_suspension(p_user uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$BEGIN
          PERFORM nextval('permission_checks');RETURN (SELECT CASE WHEN suspended THEN '{}'::jsonb END FROM permissions WHERE user_id=p_user);END$$;
        INSERT INTO veo_teams VALUES('${id(10)}','${id(1)}','${id(100)}'),('${id(11)}','${id(1)}','${id(101)}');
        INSERT INTO veo_intake_dispatch VALUES('${id(10)}','2026-11-24'),('${id(11)}','2026-11-23');
        INSERT INTO veo_telegram_groups VALUES('${id(1)}',-100,true,true);`);
    for (let n = 100; n < 120; n++) {
        await db.exec(`INSERT INTO users VALUES('${id(n)}',true);INSERT INTO permissions VALUES('${id(n)}',true,false);
            INSERT INTO veo_accounts VALUES('${id(n)}',true,'${n < 102 ? 'manager' : 'member'}','${id(1)}','${id(100)}');
            INSERT INTO veo_intake_readiness VALUES('${id(n)}','busy','2026-11-26');
            INSERT INTO veo_telegram_memberships VALUES('${id(n)}',-100,${n},'2026-11-24T23:59:00Z');
            INSERT INTO veo_worker_mappings VALUES('${id(n)}',${n});`);
    }
    const source = fs.readFileSync('supabase/migrations/202611080008_veo_automatic_editor_dispatch.sql', 'utf8').replace(/\r\n/g, '\n');
    const canonical = source.match(/CREATE FUNCTION veo_dispatch_editor_allowed\([\s\S]*?\$\$;/)![0];
    await db.exec(canonical.replace('CREATE FUNCTION veo_dispatch_editor_allowed(', 'CREATE FUNCTION veo_dispatch_editor_allowed_before_discipline('));
    await db.exec(`CREATE FUNCTION veo_dispatch_editor_allowed(p_user uuid,p_team uuid,p_page uuid,p_chat bigint,p_now timestamptz) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
        SELECT veo_member_suspension(p_user) IS NULL AND veo_dispatch_editor_allowed_before_discipline(p_user,p_team,p_page,p_chat,p_now)$$;
        CREATE FUNCTION veo_automatic_intake_tick(p_tenant uuid,p_now timestamptz DEFAULT clock_timestamp()) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET jit=off AS $$
        DECLARE inquiry record;route record;BEGIN SELECT p_tenant page_id INTO inquiry;
        SELECT t.id team_id,l.chat_id INTO route FROM veo_teams t CROSS JOIN(SELECT -100::bigint chat_id) l
        WHERE t.tenant_id=p_tenant ORDER BY ${originalQuery}(SELECT max(created_at) FROM veo_intake_dispatch WHERE team_id=t.id) ASC NULLS FIRST,t.id LIMIT 1;
        RETURN to_jsonb(route);END$$;
        REVOKE ALL ON FUNCTION veo_automatic_intake_tick(uuid,timestamptz) FROM PUBLIC,anon,authenticated;
        GRANT EXECUTE ON FUNCTION veo_automatic_intake_tick(uuid,timestamptz) TO service_role;`);
    before = await properties();
}, 30000);
afterAll(async () => { await db?.close(); });
it('preserves the fallback route when no staff are ready', async () => { expect((await compare()).team_id).toBe(id(11)); });
it('preserves eligible manager and member routing without dropping canonical denials', async () => {
    expect((await compare(`UPDATE veo_intake_readiness SET status='ready' WHERE user_id='${id(102)}'`)).team_id).toBe(id(10));
    expect((await compare(`UPDATE veo_intake_readiness SET status='ready' WHERE user_id='${id(100)}'`)).team_id).toBe(id(10));
    for (const deny of [`UPDATE permissions SET suspended=true`, `UPDATE permissions SET allowed=false`, `UPDATE users SET is_active=false`,
        `UPDATE veo_intake_readiness SET expires_at='2026-11-24'`, `UPDATE veo_worker_mappings SET telegram_user_id=9999`]) {
        expect((await compare(`UPDATE veo_intake_readiness SET status='ready' WHERE user_id='${id(102)}';${deny}`)).team_id).toBe(id(11));
    }
});
it('avoids canonical permission work for unavailable staff', async () => {
    await db.exec('BEGIN');try {
        await db.exec('ALTER SEQUENCE permission_checks RESTART WITH 1');await route();
        expect((await db.query<any>('SELECT is_called FROM permission_checks')).rows[0].is_called).toBe(true);
        await db.exec(migration().replace(/^BEGIN;|^COMMIT;/gm, ''));await db.exec('ALTER SEQUENCE permission_checks RESTART WITH 1');await route();
        expect((await db.query<any>('SELECT is_called FROM permission_checks')).rows[0].is_called).toBe(false);
    } finally { await db.exec('ROLLBACK'); }
});
it('preserves function identity, grants and settings and applies idempotently', async () => {
    await db.exec('BEGIN');try {
        await db.exec(migration().replace(/^BEGIN;|^COMMIT;/gm, ''));expect(await properties()).toEqual(before);
        await db.exec(migration().replace(/^BEGIN;|^COMMIT;/gm, ''));expect(await properties()).toEqual(before);
    } finally { await db.exec('ROLLBACK'); }
});
