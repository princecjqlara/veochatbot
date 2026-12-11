// The only pilot command allowed to connect to the source: catalog reads only.
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertProjectCredentials } from '../lib/database-migration-safety.mjs';

const root = 'D:/VEO-Local-Test';
await fs.mkdir(path.join(root, 'evidence'), { recursive: true });
const env = parseEnv(await fs.readFile('.env.local', 'utf8'));
const expected = env.VEO_DATABASE_PROJECT_REF;
const { connectionString } = assertProjectCredentials(env, expected);
const db = new pg.Client({ connectionString, ssl: { rejectUnauthorized: false },
    application_name: 'veo-local-pilot-catalog-only', connectionTimeoutMillis: 8000,
    statement_timeout: 8000, query_timeout: 10000, options: '-c default_transaction_read_only=on' });
db.on('error', () => {});
const report = { at: new Date().toISOString(), source_project: expected, read_only: true, source_writes: 0 };
try {
    await db.connect();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    report.version = (await db.query("SELECT version(),current_setting('server_version_num')::int number")).rows[0];
    report.extensions = (await db.query('SELECT e.extname,e.extversion,n.nspname schema FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace ORDER BY 1')).rows;
    report.schemas = (await db.query("SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname<>'information_schema' ORDER BY 1")).rows;
    report.columns = (await db.query("SELECT table_schema,table_name,column_name,udt_schema,udt_name,column_default,is_nullable,is_generated,is_identity FROM information_schema.columns WHERE table_schema IN('public','app_private','storage','auth') ORDER BY 1,2,ordinal_position")).rows;
    report.functions = (await db.query("SELECT n.nspname schema,p.proname name,pg_get_function_identity_arguments(p.oid) args,l.lanname language,p.prosecdef security_definer,p.proacl::text acl,pg_get_functiondef(p.oid) definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname IN('public','app_private') AND p.prokind='f' AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.objid=p.oid AND d.deptype='e') ORDER BY 1,2,3")).rows;
    report.triggers = (await db.query("SELECT n.nspname schema,c.relname table_name,t.tgname name,pg_get_triggerdef(t.oid) definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND n.nspname IN('public','app_private') ORDER BY 1,2,3")).rows;
    report.tables = (await db.query("SELECT n.nspname schema,c.relname name,c.relkind,c.relrowsecurity,c.relacl::text acl,c.reltuples::bigint estimated_rows FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('public','app_private') AND c.relkind IN('r','p','v','m') ORDER BY 1,2")).rows;
    report.policies = (await db.query("SELECT * FROM pg_policies WHERE schemaname IN('public','app_private','storage') ORDER BY schemaname,tablename,policyname")).rows;
    report.sequences = (await db.query("SELECT schemaname,sequencename,data_type,start_value,min_value,max_value,increment_by,cycle FROM pg_sequences WHERE schemaname IN('public','app_private') ORDER BY 1,2")).rows;
    report.roles = (await db.query("SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolbypassrls FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY 1")).rows;
    report.jobs = report.schemas.some(s => s.nspname === 'cron') ? (await db.query('SELECT jobid,schedule,command,database,username,active FROM cron.job ORDER BY jobid')).rows : [];
    report.storage_buckets = (await db.query('SELECT id,name,public,file_size_limit,allowed_mime_types FROM storage.buckets ORDER BY id')).rows;
    await db.query('ROLLBACK');
    report.passed = true;
} catch (error) { report.passed = false; report.error = String(error.message).replace(/postgres(?:ql)?:\/\/\S+/g, '[redacted]');process.exitCode = 1; }
finally { await db.end().catch(() => {});await fs.writeFile(path.join(root, 'evidence/source-inventory.json'), JSON.stringify(report, null, 2)); }
console.log(JSON.stringify({ passed: report.passed, version: report.version, extensions: report.extensions,
    functions: report.functions?.length, tables: report.tables?.length, triggers: report.triggers?.length,
    policies: report.policies?.length, sequences: report.sequences?.length, jobs: report.jobs?.length, error: report.error }));
