import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {schemaMigrationPlan} from './database-migration-safety.mjs';

// Only this in-memory database receives restored records. No credentials,
// operational triggers, persistent data directory or customer output.
export async function openHistoryRehearsal() {
    const local=await PGlite.create();
    try {
        const plan=schemaMigrationPlan();
        const migration=name=>plan.find(item=>item.name.startsWith(name+'_')).sql;
        const reporting=migration('202612150005');
        const codec=migration('202612020002').match(/CREATE FUNCTION app_private\.veo_archive_key\([\s\S]*?END \$\$;/)[0];
        await local.exec(`CREATE SCHEMA app_private;
            CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
            CREATE TABLE public.pages(id uuid PRIMARY KEY,veo_tenant_id uuid);
            CREATE TABLE public.veo_event_inbox(event_key text PRIMARY KEY);
            CREATE TABLE app_private.veo_event_archives(archive_number int PRIMARY KEY,state text,page_id uuid,
                tenant_id uuid,row_count int,raw_bytes int,raw_sha256 text,first_at timestamptz DEFAULT '-infinity',last_at timestamptz DEFAULT 'infinity');
            CREATE TABLE app_private.veo_event_archive_keys(archive_number int,ordinal int,event_key bytea PRIMARY KEY);
            ${codec}
            ${reporting.slice(reporting.indexOf('CREATE TABLE'),reporting.indexOf('-- Atomically'))}
            ${reporting.slice(reporting.indexOf('CREATE FUNCTION app_private.veo_report_history('),reporting.indexOf('-- Cursor'))}`);
    } catch(error) {
        await local.close();
        throw error;
    }
    async function verify(m,lines) {
        await local.query('INSERT INTO pages VALUES($1,$2) ON CONFLICT DO NOTHING',[m.page_id,m.tenant_id]);
        await local.query("INSERT INTO app_private.veo_event_archives VALUES($1,'committed',$2,$3,$4,$5,$6)",
            [m.archive_number,m.page_id,m.tenant_id,m.row_count,m.raw_bytes,m.raw_sha256]);
        await local.query(`INSERT INTO app_private.veo_event_archive_keys
            SELECT $1,n-1,decode(k,'hex') FROM unnest($2::text[]) WITH ORDINALITY AS keys(k,n)`,[m.archive_number,m.keys]);
        const project=()=>local.query('SELECT app_private.veo_project_history($1,$2) n',[m.archive_number,lines]);
        const count=(await project()).rows[0].n;
        assert.equal((await project()).rows[0].n,count);
        const result=(await local.query(`WITH restored AS (
            SELECT h.* FROM app_private.veo_report_history($1,'infinity') h
            JOIN app_private.veo_event_archive_keys k ON k.event_key=app_private.veo_archive_key(h.event_key)
            WHERE k.archive_number=$3
        ), original AS (
            SELECT r->>'event_key' event_key,(r->>'occurred_at')::timestamptz occurred_at,
            app_private.veo_report_messages(r->'payload') msgs FROM unnest($2::jsonb[]) r
        ), diff AS (
            (SELECT * FROM original WHERE msgs<>'[]' EXCEPT ALL SELECT * FROM restored)
            UNION ALL (SELECT * FROM restored EXCEPT ALL SELECT * FROM original)
        )
        SELECT (SELECT count(*)::int FROM diff) differences,
            (SELECT count(*)::int FROM restored) events,
            (SELECT count(*)::int FROM restored CROSS JOIN LATERAL jsonb_array_elements(msgs)) messages,
            (SELECT pg_column_size(events)+pg_column_size(senders) FROM app_private.veo_history_reports WHERE archive_number=$3) stored_fields_bytes,
            (SELECT pg_total_relation_size('app_private.veo_history_reports')::int) allocated_bytes`,[m.page_id,lines,m.archive_number])).rows[0];
        assert.equal(result.differences,0);
        assert.equal(result.events,count);
        return result;
    }
    return {verify,close:()=>local.close()};
}

export async function rehearseHistory(m,lines) {
    const local=await openHistoryRehearsal();
    try {return await local.verify(m,lines);}
    finally {await local.close();}
}
