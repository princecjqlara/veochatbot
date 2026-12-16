import {queueAudit} from './lib/veo-queue-audit.mjs';
import {retainedGrowth,projectHeadroom} from './lib/veo-headroom.mjs';
// On-demand aggregate measurements only. Never start cleanup or a scheduler.
import pg from 'pg';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';

const env = process.env;
const ref = env.VEO_DATABASE_PROJECT_REF;
const endpoint = assertProjectCredentials(env, ref);
const uri = new URL(endpoint.connectionString);
const db = new pg.Client({
    host: uri.hostname, port: Number(uri.port || 5432), database: decodeURIComponent(uri.pathname.slice(1) || 'postgres'),
    user: decodeURIComponent(uri.username), password: decodeURIComponent(uri.password),
    application_name: 'veo_capacity_report', ssl: { rejectUnauthorized: true, servername: uri.hostname },
    connectionTimeoutMillis: 8000, query_timeout: 18000
});
db.on('error', () => {});
const detail = process.argv.includes('--detail');
const report = { measuredAt: new Date().toISOString(), detail, databaseWrites: 0,
    dashboardOnly: ['billing plan', 'logs ingest', 'egress', 'cached egress', 'monthly active users',
        'realtime usage', 'edge invocations', 'compute usage', 'organization totals'] };
let stage = 'connect';
async function read(label, sql) {
    stage = label;
    report[label] = (await db.query(sql)).rows;
}
async function metrics() {
    const response = await fetch('https://' + ref + '.supabase.co/customer/v1/privileged/metrics', {
        redirect: 'error', signal: AbortSignal.timeout(10000), cache: 'no-store',
        headers: { Authorization: 'Basic ' + Buffer.from('service_role:' + env.SUPABASE_SERVICE_ROLE_KEY).toString('base64') }
    });
    if (!response.ok) throw Error('Metrics unavailable');
    const body = await response.text();
    if (body.length > 5000000) throw Error('Invalid metrics');
    const snapshot = {};
    for (const line of body.split('\n')) {
        const sample = /^(node_filesystem_(?:avail|size)_bytes|pg_wal_size_mb|node_memory_MemAvailable_bytes|node_memory_MemTotal_bytes|node_time_seconds|node_load1|node_load5)(?:\{([^}]*)\})?\s+([\d.eE+-]+)/.exec(line);
        if (!sample || (sample[1].startsWith('node_filesystem_') && !/(?:^|,)mountpoint="\/data"(?:,|$)/.test(sample[2]))) continue;
        const value = Number(sample[3]);
        if (!Number.isFinite(value) || value < 0 || Object.hasOwn(snapshot, sample[1])) throw Error('Invalid sample');
        snapshot[sample[1]] = value;
    }
    const { node_filesystem_avail_bytes: free, node_filesystem_size_bytes: size } = snapshot;
    if (!(size > 0 && free >= 0 && free <= size && Math.abs(Date.now()/1000 - snapshot.node_time_seconds) < 180))
        throw Error('Missing or stale metrics');
    return { ...snapshot, percentUnavailable: Math.round((1-free/size)*1000)/10 };
}
try {
    await db.connect();
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='12s'; SET LOCAL lock_timeout='500ms'; SET LOCAL max_parallel_workers_per_gather=0");
    await read('database', `SELECT pg_database_size(current_database()) AS bytes,
        current_setting('max_connections')::int AS connection_limit,
        (SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend') AS open_clients,
        (SELECT count(*) FROM pg_replication_slots) AS replication_slots,
        (SELECT count(*) FROM pg_publication_tables WHERE pubname='supabase_realtime') AS realtime_tables,
        (SELECT count(*) FROM cron.job WHERE active) AS active_jobs,
        (SELECT count(*) FROM cron.job_run_details) AS job_history`);
    await read('largest', `SELECT schemaname,relname,n_live_tup AS estimated_rows,n_dead_tup AS estimated_dead,
        pg_total_relation_size(relid) AS bytes,pg_indexes_size(relid) AS index_bytes
        FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 10`);
    await read('storage', `SELECT bucket_id,count(*) AS objects,sum((metadata->>'size')::bigint) AS bytes
        FROM storage.objects GROUP BY bucket_id ORDER BY 3 DESC`);
    await read('logging', `SELECT name,setting FROM pg_settings WHERE name IN
        ('log_statement','log_duration','log_connections','log_disconnections','log_min_duration_statement',
         'log_min_duration_sample','log_min_messages','pgaudit.log') ORDER BY name`);
    // These are cumulative counters. They do not represent retained files or billed log bytes.
    await read('temporaryIO', `SELECT stats_reset, temp_files, temp_bytes, deadlocks
        FROM pg_stat_database WHERE datname=current_database()`);
    if (process.argv.includes('--spill')) {
        // Return only fixed workload labels. Never export statement text, arguments or users.
        await read('statementStats', `SELECT stats_reset FROM extensions.pg_stat_statements_info`);
        await read('statementSpill', `WITH measured AS (
            SELECT CASE
                WHEN query ILIKE '%pg_stat_statements%' THEN 'statistics'
                WHEN query ILIKE '%veo_calendar_messages%' THEN 'calendar storage'
                WHEN query ILIKE '%veo_event_inbox%' THEN 'inbox'
                WHEN query ILIKE '%veo_calendar_%' THEN 'calendar'
                WHEN query ILIKE '%veo_claim_events%' THEN 'event claim'
                WHEN query ILIKE '%veo_demographic%' THEN 'demographics'
                WHEN query ILIKE '%veo_storage_%' THEN 'storage'
                WHEN query ILIKE '%contacts%' THEN 'contacts'
                WHEN query ILIKE '%chatbot_%' THEN 'chatbot'
                ELSE 'other' END AS area, calls, total_exec_time, temp_blks_written
            FROM extensions.pg_stat_statements
            WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND toplevel
        ) SELECT area, sum(calls) AS calls, round(sum(total_exec_time)) AS milliseconds,
            sum(temp_blks_written)*current_setting('block_size')::integer AS temp_bytes
            FROM measured GROUP BY area ORDER BY temp_bytes DESC,area`);
    }
    await read('activity', `SELECT schemaname,sum(n_tup_ins) AS inserted,sum(n_tup_upd) AS updated,
        sum(n_tup_del) AS deleted FROM pg_stat_user_tables WHERE schemaname IN ('public','app_private','storage','cron')
        GROUP BY schemaname ORDER BY schemaname`);
    if (process.argv.includes('--archive-window')) {
        // A single pair can run under migration 029. Staged files do not age out.
        // The live readiness RPC still decides whether a transfer is allowed.
        await read('archiveWindow', `WITH batch AS (
            SELECT greatest(created_at,committed_at) created_at,compressed_bytes::bigint*2 amount,state
            FROM app_private.veo_event_archives
            WHERE greatest(created_at,committed_at)>=statement_timestamp()-interval '24 hours' OR state='staged'
        ), releases AS (
            SELECT created_at + interval '24 hours' AS expires,
                sum(amount) OVER(ORDER BY created_at) AS released
            FROM batch WHERE state<>'staged'
        ), totals AS (
            SELECT coalesce(sum(amount),0) AS used,count(*) FILTER(WHERE state='staged') AS staged
            FROM batch
        )
        SELECT public.veo_event_archive_readiness() gate,staged,used AS rolling_bytes,
            524288 AS reservation_bytes,6000000 AS rolling_limit,
            CASE WHEN used+524288>6000000 THEN (
                SELECT to_char(min(expires) AT TIME ZONE 'Asia/Manila','YYYY-MM-DD HH24:MI:SS.US')
                FROM releases WHERE used-released+524288<=6000000
            ) END AS earliest_window_manila FROM totals`);
    }
    if (process.argv.includes('--archive-plan')) {
        // The worker uses UTC row_to_json and a strict 8192 byte ceiling. Only
        // aggregate numbers leave the database. Never acquire a worker lease.
        stage = 'archiveRules';
        await db.query("SET LOCAL timezone='UTC'; SET LOCAL datestyle='ISO,YMD'; SET LOCAL jit=off");
        await read('archiveRules', `SELECT proname, strpos(prosrc,'veo_lossless_event_retention_v1')>0 AS lossless
          FROM pg_proc WHERE pronamespace='public'::regnamespace
          AND proname IN ('veo_event_archive_next','veo_event_archive_prepare','veo_event_archive_commit')
          ORDER BY proname`);
        if (report.archiveRules.length !== 3 || !report.archiveRules.every(row => row.lossless))
            throw Error('Unexpected archive policy');
        await read('archiveFootprint', `SELECT relname, pg_table_size(relid) AS data_bytes,
            pg_indexes_size(relid) AS index_bytes FROM pg_stat_user_tables
            WHERE (schemaname='public' AND relname='veo_event_inbox') OR (schemaname='app_private'
            AND relname IN ('veo_event_archives','veo_event_archive_keys','veo_calendar_messages_compact','veo_calendar_archived_keys'))
            ORDER BY relname`);
        await read('archiveReferences', `SELECT
          (SELECT count(*) FROM app_private.veo_event_archive_keys) AS replay_keys,
          (SELECT count(*) FROM app_private.veo_calendar_archived_keys) AS calendar_keys,
          (SELECT count(*) FROM public.conversation_export_jobs WHERE status<>'completed') AS unfinished_exports,
          (SELECT sum(row_count) FROM app_private.veo_event_archives WHERE state='committed') AS archived_rows,
          (SELECT sum(compressed_bytes) FROM app_private.veo_event_archives WHERE state='committed') AS single_copy_bytes`);
        await read('archiveCalendar', `SELECT manual_source, count(*) AS rows,
          count(*) FILTER (WHERE occurred_at<now()-interval '14 days') AS older_than_14d,
          count(*) FILTER (WHERE occurred_at<now()-interval '30 days') AS older_than_30d,
          sum(pg_column_size(c)) FILTER (WHERE occurred_at<now()-interval '14 days') AS older_tuple_bytes
          FROM app_private.veo_calendar_messages_compact c GROUP BY manual_source ORDER BY manual_source`);
        // Range scans match the live archive's physical traversal, with a single
        // read-only snapshot so inserts and updates cannot skew adjacent ranges.
        stage = 'archiveEvents';
        const blocks = Number((await db.query(`SELECT ceil(pg_relation_size('public.veo_event_inbox')::numeric /
            current_setting('block_size')::int) AS n`)).rows[0].n);
        const totals = new Map();
        const step = 4096;
        for (let begin = 0; begin < blocks; begin += step) {
            const batch = await db.query(`WITH measured AS MATERIALIZED (
                SELECT CASE
                  WHEN i.status IS DISTINCT FROM 'done' THEN 'unfinished'
                  WHEN i.last_error IS NOT NULL OR i.lease_until IS NOT NULL THEN 'error_or_lease'
                  WHEN i.received_at IS NULL OR i.received_at>=now()-interval '7 days' THEN 'recent'
                  WHEN p.veo_tenant_id IS NULL THEN 'unscoped'
                  WHEN EXISTS(SELECT 1 FROM public.conversation_export_jobs j WHERE j.page_id=i.page_id AND j.status<>'completed') THEN 'export'
                  WHEN octet_length(i.event_key)>1800 THEN 'oversize'
                  ELSE NULL END AS blocked,
                  pg_column_size(i) AS bytes, octet_length(row_to_json(i)::text) AS serialized,
                  i.payload='{}'::jsonb AS empty_payload, i.received_at<now()-interval '30 days' AS old
                FROM public.veo_event_inbox i LEFT JOIN public.pages p ON p.id=i.page_id
                WHERE i.ctid>=$1::tid AND i.ctid<$2::tid
            )
            SELECT coalesce(blocked, CASE WHEN serialized>=8192 THEN 'oversize'
              WHEN empty_payload THEN 'candidate_empty' ELSE 'candidate_payload' END) AS category,
              count(*) AS rows, sum(bytes) AS tuple_bytes, sum(serialized+1) AS jsonl_bytes,
              count(*) FILTER (WHERE old) AS older_than_30d
              FROM measured GROUP BY 1`, ['('+begin+',0)', '('+(begin+step)+',0)']);
            for (const { category, ...values } of batch.rows) {
                const total = totals.get(category) || { category };
                for (const [key, value] of Object.entries(values)) total[key] = (total[key] || 0) + Number(value);
                totals.set(category,total);
            }
        }
        report.archiveEvents = [...totals.values()].sort((a,b)=>a.category.localeCompare(b.category));
    }
    if (process.argv.includes('--queue')) {
        stage='queue';
        report.queue=await queueAudit(db);
    }
    if (process.argv.includes('--growth')) {
        stage='retainedDaily';
        await db.query("SET LOCAL timezone='Asia/Manila'; SET LOCAL jit=off");
        report.retainedDaily=await retainedGrowth(db);
        report.headroom=projectHeadroom(report.database[0].bytes,report.retainedDaily);
    }
    if (detail) {
        await read('inbox', `SELECT status,count(*) AS rows,
          count(*) FILTER(WHERE received_at<now()-interval '7 days') AS older_than_7d,
          count(*) FILTER(WHERE received_at<now()-interval '30 days') AS older_than_30d,
          count(*) FILTER(WHERE last_error IS NOT NULL) AS with_errors FROM public.veo_event_inbox GROUP BY status`);
        await read('calendar', `SELECT count(*) AS rows, count(*) FILTER(WHERE occurred_at<now()-interval '14 days') AS older_than_14d,
            count(*) FILTER(WHERE occurred_at<now()-interval '30 days') AS older_than_30d FROM app_private.veo_calendar_messages_compact`);
        await read('drafts', `SELECT count(*) AS expired_unlinked_photos,coalesce(sum((o.metadata->>'size')::bigint),0) AS bytes
          FROM public.veo_photo_objects p JOIN storage.objects o ON o.bucket_id='veo-conversation-submissions' AND o.name=p.object_path
          WHERE p.deleted_at IS NULL AND p.expires_at<now()
            AND NOT EXISTS(SELECT 1 FROM public.veo_deal_review_photos f WHERE f.object_path=p.object_path AND f.review_id IS NOT NULL)
            AND NOT EXISTS(SELECT 1 FROM public.veo_submissions s WHERE s.object_path=p.object_path)
            AND NOT EXISTS(SELECT 1 FROM public.veo_receipts r WHERE r.object_path=p.object_path)`);
        await read('protectedcounts', `SELECT (SELECT count(*) FROM public.chatbot_configs) AS chatbot_configs,
          (SELECT count(*) FROM public.chatbot_configs WHERE enabled) AS enabled_configs,
          (SELECT count(*) FROM public.chatbot_contact_states) AS chatbot_states,
          (SELECT count(*) FROM public.chatbot_knowledge_documents) AS knowledge_docs,
          (SELECT count(*) FROM public.chatbot_knowledge_chunks) AS knowledge_chunks,
          (SELECT count(*) FROM public.veo_teams) AS teams,
          (SELECT count(*) FROM public.veo_accounts) AS accounts,
          (SELECT count(*) FROM public.veo_salary_days) AS salary_days,
          (SELECT count(*) FROM public.veo_salary_adjustments) AS salary_adjustments,
          (SELECT count(*) FROM public.veo_operating_quotas) AS quotas,
          (SELECT count(*) FROM public.veo_deal_incentives) AS incentives,
          (SELECT count(*) FROM public.veo_orders) AS orders,
          (SELECT count(*) FROM public.veo_payments) AS payments,
          (SELECT count(*) FROM public.contacts) AS contacts`);
        await read('retiredsizes', `SELECT relname,pg_total_relation_size(relid) AS bytes,
          pg_indexes_size(relid) AS index_bytes FROM pg_stat_user_tables
          WHERE schemaname='public' AND relname IN ('campaigns','campaign_recipients','campaign_delivery_failures')
          ORDER BY relname`);
        await read('retiredstatus', `SELECT count(*) AS campaigns,
          count(*) FILTER(WHERE status IN ('sending','scheduled') OR background_delivery_enabled
            OR loop_status='active' OR next_attempt_at IS NOT NULL) AS active,
          (SELECT count(*) FROM public.campaign_delivery_failures) AS failures,
          (SELECT count(*) FROM public.outbound_message_events WHERE source_type='campaign') AS outbound_events,
          (SELECT count(*) FROM public.chatbot_follow_up_jobs WHERE status='pending') AS pending_chatbot_jobs
          FROM public.campaigns`);
        await read('retiredqueue', `SELECT r.status, count(*) AS recipients, count(r.claim_token) AS claimed,
          count(*) FILTER(WHERE EXISTS (
            SELECT 1 FROM public.outbound_message_events e
            WHERE e.source_type='campaign' AND e.source_id::text=c.id::text
              AND e.page_id=c.page_id AND e.contact_id=r.contact_id
          )) AS with_outbound_event
          FROM public.campaign_recipients r JOIN public.campaigns c ON c.id=r.campaign_id
          GROUP BY r.status ORDER BY r.status`);
        await read('history', 'SELECT public.veo_cleanup_history(p_execute=>false) AS dry_run');
    }
    await db.query('ROLLBACK');
    stage = 'metrics';
    report.host = await metrics();
} catch (error) {
    report.incomplete = { stage, code: error.code || 'UNAVAILABLE' };
    process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    console.log(JSON.stringify(report,null,2));
}
