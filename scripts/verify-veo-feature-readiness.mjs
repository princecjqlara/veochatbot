import {storageGate} from './lib/veo-headroom.mjs';
// Read-only schema/credential inventory. Does not invoke jobs or send messages.
import fs from 'node:fs';
import pg from 'pg';
import { applicationRpcs } from './lib/application-rpcs.mjs';
import { assertProjectCredentials, schemaMigrationPlan } from './lib/database-migration-safety.mjs';
import { RESTORED_PROJECT, restoredCatalogQuery, migrationInventory } from './lib/veo-restored-baseline.mjs';
import { migrationConnectionOptions } from './lib/migration-retry.mjs';
const expected = process.env.VEO_DATABASE_PROJECT_REF;
const endpoint = assertProjectCredentials(process.env, expected);
const { calls } = applicationRpcs();
const options = await migrationConnectionOptions(endpoint.connectionString);
options.ssl.rejectUnauthorized = true;
const plan = schemaMigrationPlan(), db = new pg.Client({ ...options, connectionTimeoutMillis: 8000, query_timeout: 15000 });
const features = {
    accounts: { tables: ['users', 'user_pages', 'veo_accounts', 'veo_tenants', 'veo_teams'], functions: ['veo_scope', 'veo_recover_account_login'] },
    chatbot: { tables: ['chatbot_configs', 'chatbot_knowledge_documents', 'chatbot_knowledge_chunks', 'chatbot_contact_states'], functions: [] },
    contacts_and_tags: { tables: ['contacts', 'tags', 'contact_tags'], functions: ['veo_seed_contact_identities'] },
    orders_and_payments: { tables: ['veo_orders', 'veo_payments', 'veo_business_orders'], functions: ['veo_observe_business_orders', 'veo_action'] },
    receipts_and_delivery: { tables: ['veo_receipts', 'veo_submissions', 'veo_photo_objects'], functions: ['veo_receipt_requirements', 'veo_handoff'] },
    calendar_and_costs: { tables: ['veo_ad_spend_coverage', 'veo_daily_targets'], functions: ['veo_calendar_inputs', 'veo_calendar_day_details', 'veo_calendar_created_orders', 'veo_finance_days'] },
    background_jobs: { tables: ['veo_event_inbox', 'veo_source_jobs', 'veo_background_job_leases'], functions: ['veo_claim_background_job', 'veo_release_background_job', 'veo_claim_events'] },
    storage_protection: { tables: [], functions: ['veo_storage_maintenance', 'veo_storage_status', 'veo_record_storage_metrics', 'veo_owner_storage_health'] }
};
await db.connect();
try {
    await db.query('BEGIN READ ONLY'); await db.query("SET LOCAL statement_timeout='10s'");
    const installed = (await db.query('SELECT filename,sha256,project_ref FROM app_private.veobot_project_migrations')).rows;
    const evidence = expected === RESTORED_PROJECT ? (await db.query(restoredCatalogQuery)).rows[0] : {};
    const history = migrationInventory(plan, installed, expected, evidence);
    const { failures } = history;
    const tables = new Set((await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows.map(r => r.tablename));
    const functions = new Set((await db.query("SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND prokind='f' AND has_function_privilege('service_role',oid,'EXECUTE')")).rows.map(r => r.proname));
    const missingRpcs = [...calls].filter(name => !functions.has(name));
    const readiness = Object.fromEntries(Object.entries(features).map(([name, spec]) => {
        const missing = [...spec.tables.filter(t => !tables.has(t)), ...spec.functions.filter(f => !functions.has(f))];
        return [name, { schemaReady: !missing.length, missing }];
    }));
    const invalidIndexes = (await db.query("SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','app_private') AND(NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive)")).rows;
    const privacy = (await db.query("SELECT bool_and(NOT has_function_privilege('anon',oid,'EXECUTE') AND NOT has_function_privilege('authenticated',oid,'EXECUTE')) private FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN('veo_claim_background_job','veo_release_background_job','veo_calendar_day_details','veo_calendar_created_orders','veo_recover_account_login','veo_seed_contact_identities')")).rows[0].private;
    const inventory = (await db.query("SELECT pg_database_size(current_database())::text database_bytes,(SELECT count(*) FROM veo_accounts) accounts,(SELECT count(*) FROM veo_accounts a JOIN users u ON u.id=a.user_id WHERE a.active AND(NOT u.is_active OR u.email IS NULL OR u.password_hash IS NULL)) account_logins_pending,(SELECT count(*) FROM chatbot_configs) chatbot_configurations,(SELECT count(*) FROM chatbot_knowledge_documents) knowledge_documents,(SELECT count(*) FROM contacts) contacts,(SELECT count(*) FROM veo_ad_spend_coverage) spend_coverage_rows")).rows[0];
    const largest = (await db.query("SELECT relname,pg_total_relation_size(relid)::text bytes FROM pg_catalog.pg_statio_user_tables WHERE schemaname='public' ORDER BY pg_total_relation_size(relid) DESC LIMIT 6")).rows;
    const bucket = (await db.query("SELECT public FROM storage.buckets WHERE id='veo-conversation-submissions'")).rows[0];
    const historyReporting = (await db.query("SELECT to_regclass('app_private.veo_history_reports') IS NOT NULL AS installed")).rows[0];
    if (historyReporting.installed) {
        const status = (await db.query(`SELECT count(*)::int AS pending,
          has_function_privilege('authenticated','public.veo_export_history(uuid,uuid)','EXECUTE') OR
          has_function_privilege('anon','public.veo_export_history(uuid,uuid)','EXECUTE') OR
          has_table_privilege('service_role','app_private.veo_history_reports','SELECT') AS exposed
          FROM app_private.veo_event_archives a LEFT JOIN app_private.veo_history_reports h USING(archive_number)
          WHERE a.state='committed' AND h.archive_number IS NULL`)).rows[0];
        const compact = (await db.query(`SELECT
          (SELECT count(*)=4 AND bool_and(
            NOT has_function_privilege('anon',oid,'EXECUTE')
            AND NOT has_function_privilege('authenticated',oid,'EXECUTE')
            AND NOT has_function_privilege('service_role',oid,'EXECUTE'))
            FROM pg_proc WHERE pronamespace='app_private'::regnamespace AND oid IN (
              to_regprocedure('app_private.veo_history_ids(integer)'),
              to_regprocedure('app_private.veo_history_mid(bytea)'),
              to_regprocedure('app_private.veo_history_pack(integer,jsonb)'),
              to_regprocedure('app_private.veo_history_expand(integer,jsonb,bytea)'))) AS private_codecs,
          (SELECT count(*)=3 AND bool_and(strpos(prosrc,'app_private.veo_history_expand(')>0)
            FROM pg_proc WHERE oid IN (
              to_regprocedure('app_private.veo_project_history(integer,text[])'),
              to_regprocedure('app_private.veo_report_history(uuid,timestamptz,timestamptz,timestamptz)'),
              to_regprocedure('public.veo_demographic_sources_base(uuid,uuid)'))) AS readers_ready`)).rows[0];
        Object.assign(historyReporting,status,compact);
    }
    // Only aggregates leave the database. A healthy schema can still have
    // stuck customer conversations or an accidentally exposed maintenance RPC.
    const queue = tables.has('veo_event_inbox') ? (await db.query(`SELECT
        count(*)::int AS pending,
        count(*) FILTER (WHERE last_error IS NOT NULL)::int AS failures,
        count(*) FILTER (WHERE last_error IS NOT NULL AND attempts >= 10)::int AS repeated,
        count(*) FILTER (WHERE last_error IS NOT NULL AND occurred_at < now()-interval '7 days'
            AND received_at < now()-interval '7 days')::int AS old_failures,
        count(*) FILTER (WHERE lease_until < now())::int AS expired_leases,
        coalesce(max(attempts),0) AS peak_attempts
        FROM public.veo_event_inbox WHERE status <> 'done'`)).rows[0] : null;
    const echoReviewPrivate = (await db.query(`SELECT count(*)=2 AND bool_and(
        NOT has_function_privilege('anon',oid,'EXECUTE')
        AND NOT has_function_privilege('authenticated',oid,'EXECUTE')
        AND NOT has_function_privilege('service_role',oid,'EXECUTE')) AS ok
        FROM pg_proc WHERE pronamespace='app_private'::regnamespace AND oid IN (
            to_regprocedure('app_private.veo_echo_review(text,integer)'),
            to_regprocedure('app_private.veo_plain_page_echo(public.veo_event_inbox,text)'))`)).rows[0].ok;
    const storage = storageGate(inventory.database_bytes);
    const passed = echoReviewPrivate && storage.ready && historyReporting.private_codecs && historyReporting.readers_ready && historyReporting.installed && !historyReporting.pending && !historyReporting.exposed && calls.size > 0 && !missingRpcs.length && !failures.length && !invalidIndexes.length && privacy === true && bucket?.public === false && Object.values(readiness).every(r => r.schemaReady);
    const report = { at: new Date().toISOString(), project: expected, passed, migrations: { expected: plan.length, installed: installed.length, ...history }, publicTables: tables.size,
        rpc: { expected: calls.size, missingOrNotExecutable: missingRpcs },
        features: readiness, storage, queue, echoReviewPrivate, historyReporting, privateRecoveryFunctions: privacy, privatePhotoBucket: bucket?.public === false, invalidIndexes, inventory, largestTables: largest,
        externalDependencies: 'Staff login details, current Facebook Page credentials, ad-account permissions/spend coverage and Telegram mappings require separate operational verification.', databaseWrites: 0 };
    await db.query('ROLLBACK');
    const output = process.argv.find(a => a.startsWith('--output='))?.slice(9);
    if (output) fs.writeFileSync(output, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2)); if (!passed) process.exitCode = 1;
} finally { await db.end(); }
