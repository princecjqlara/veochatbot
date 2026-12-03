import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT, repo, runtime, client, assertCluster, writeJson, digest } from './runtime-common.mjs';

const c = await runtime(), evidence = JSON.parse(await fs.readFile(path.join(ROOT, 'evidence/full-data-reconciliation.json'), 'utf8'));
if (c.phase !== 'migration' || !evidence.passed || evidence.instance !== c.instance) throw Error('Inactive, reconciled production database required');
const files = JSON.parse(await fs.readFile(path.join(ROOT, 'evidence/file-migration.json'), 'utf8'));
if (!files.passed || files.instance !== c.instance) throw Error('Complete private file migration required');
const db = client(c); await db.connect();
try {
    await assertCluster(db, c);
    await db.query('BEGIN');
    try {
        await db.query(`CREATE SCHEMA IF NOT EXISTS local_backend_control;
          REVOKE ALL ON SCHEMA local_backend_control FROM PUBLIC,anon,authenticated;
          CREATE TABLE IF NOT EXISTS local_backend_control.identity(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),instance uuid NOT NULL,
            kind text NOT NULL CHECK(kind='veo-local-production-v1'),database_name text NOT NULL,database_budget_bytes bigint NOT NULL,disk_reserve_bytes bigint NOT NULL);
          REVOKE ALL ON local_backend_control.identity FROM PUBLIC,anon,authenticated;`);
        await db.query(`INSERT INTO local_backend_control.identity VALUES(true,$1,$2,$3,$4,$5)
          ON CONFLICT(singleton) DO UPDATE SET instance=EXCLUDED.instance,database_name=EXCLUDED.database_name,
            database_budget_bytes=EXCLUDED.database_budget_bytes,disk_reserve_bytes=EXCLUDED.disk_reserve_bytes`, [c.instance, c.kind, c.database, c.databaseBudgetBytes, c.diskReserveBytes]);
        await db.query(`CREATE OR REPLACE FUNCTION local_backend_control.check_request() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
          SET search_path=pg_catalog,local_backend_control AS $$ BEGIN
          IF NOT EXISTS(SELECT 1 FROM local_backend_control.identity WHERE database_name=current_database() AND kind='veo-local-production-v1'
            AND instance::text=(current_setting('request.headers',true)::jsonb->>'x-veo-local-instance')
            AND instance::text=(current_setting('request.jwt.claims',true)::jsonb->>'instance'))
          THEN RAISE EXCEPTION 'Production backend identity differs' USING ERRCODE='42501';END IF; END $$;
          REVOKE ALL ON FUNCTION local_backend_control.check_request() FROM PUBLIC;
          GRANT USAGE ON SCHEMA local_backend_control TO service_role,veo_listener;
          GRANT SELECT ON local_backend_control.identity TO service_role,veo_listener;
          GRANT EXECUTE ON FUNCTION local_backend_control.check_request() TO service_role;
          CREATE OR REPLACE FUNCTION local_backend_control.contacts_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
          SET search_path=pg_catalog,public AS $$ BEGIN
          IF TG_OP<>'INSERT' THEN PERFORM pg_notify('veo_local_contacts',OLD.page_id::text);END IF;
          IF TG_OP<>'DELETE' THEN PERFORM pg_notify('veo_local_contacts',NEW.page_id::text);END IF;RETURN NULL;END $$;
          DROP TRIGGER IF EXISTS veo_production_contact_updates ON public.contacts;
          CREATE TRIGGER veo_production_contact_updates AFTER INSERT OR UPDATE OR DELETE ON public.contacts
          FOR EACH ROW EXECUTE FUNCTION local_backend_control.contacts_changed();
          GRANT USAGE ON SCHEMA public,app_private,extensions,auth,storage TO service_role;
          GRANT ALL ON ALL TABLES IN SCHEMA public,app_private,storage TO service_role;
          GRANT ALL ON ALL SEQUENCES IN SCHEMA public,app_private,storage TO service_role;
          REVOKE ALL ON SCHEMA public,app_private,storage,auth,extensions FROM PUBLIC,anon,authenticated;
          REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public,app_private FROM PUBLIC;
          GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public,app_private,auth,storage TO service_role;
          GRANT USAGE ON SCHEMA public TO veo_listener;
          GRANT EXECUTE ON FUNCTION public.veo_access_context(uuid) TO veo_listener;
          UPDATE app_private.veo_calendar_compact_control SET source_oid='public.veo_calendar_messages'::regclass,enabled=false WHERE singleton;
          UPDATE app_private.veo_event_archive_control SET enabled=false,worker_token=NULL,lease_until=NULL,
            heap_file=pg_relation_filenode('public.veo_event_inbox'),heap_block=0 WHERE singleton;`);
        await db.query(await fs.readFile(path.join(repo, 'scripts/laptop-production/local-health.sql'), 'utf8'));
        await db.query('COMMIT');
    } catch (error) { await db.query('ROLLBACK'); throw error; }
    const check = (await db.query("SELECT '[1,0,0]'::extensions.vector OPERATOR(extensions.<=>) '[1,0,0]'::extensions.vector distance")).rows[0];
    if (Number(check.distance) !== 0) throw Error('Local vector extension check failed');
    const rest = [`db-uri = "postgresql://authenticator:${c.restPassword}@127.0.0.1:${c.pgPort}/${c.database}"`,
        'db-schemas = "public"', 'db-extra-search-path = "public,extensions"', 'db-pool = 6', 'db-max-rows = 10000', 'db-config = false',
        'db-pre-request = "local_backend_control.check_request"', `jwt-secret = "${c.jwtSecret}"`, 'server-host = "127.0.0.1"', `server-port = ${c.restPort}`,
        'openapi-mode = "disabled"', 'log-level = "warn"'].join('\n');
    await fs.writeFile(path.join(ROOT, 'postgrest.conf'), rest, { mode: 0o600 });
    await writeJson(path.join(ROOT, 'evidence/backend-configuration.json'), { at: new Date().toISOString(), passed: true, instance: c.instance,
        vectorDistance: check.distance, sourceDumpSha256: evidence.sourceDumpSha256, files: files.files.length,
        adaptations: ['Production instance and request JWT checks', 'Compacted calendar OID remapped', 'Archive scan state remapped and movement disabled',
            'Private service grants; browser roles revoked', 'Database health uses local disk/memory/CPU and configured local budget'],
        sourceWrites: 0, productionSwitched: false });
    console.log(JSON.stringify({ configured: true, database: c.database, privateRestPort: c.restPort, productionSwitched: false }));
} finally { await db.end(); }
