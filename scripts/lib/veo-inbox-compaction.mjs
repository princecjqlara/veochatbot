import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const migration = name => readFileSync(new URL('../../supabase/migrations/'+name+'.sql',import.meta.url),'utf8').replaceAll('\r\n','\n');
const claim = migration("202612080001_veo_bounded_event_claim_priority");
const projection = migration('202612150005_veo_history_reporting');

// Match the complete patched writer, including its projection parity check.
const packedWriter = migration('202612150014_veo_compact_history_reports')
    .split('$write$')[1];
assert(packedWriter?.includes('veo_history_pack'));
const packedProjection = projection
    .replace('INSERT INTO app_private.veo_history_reports VALUES(p_number,sender_hashes,projected)',packedWriter)
    .replace('h.events=projected','app_private.veo_history_expand(h.archive_number,h.events,h.report_hash)=projected');

function selectOnly(sql) {
    assert(sql && !/;|\b(update|delete|insert|alter|drop|commit|rollback|lock|truncate|call|execute)\b/i.test(sql));
    return sql;
}

// Read exactly the two ordered lanes, without locking or claiming events.
const lanes = selectOnly(claim.match(/ WITH customer_due AS[\s\S]*?(?= UPDATE public\.veo_event_inbox i)/)?.[0]
    .replaceAll('FOR UPDATE OF i SKIP LOCKED','').replaceAll('claim_limit','20'));
export const compareQueue = `WITH src AS (${lanes} SELECT * FROM due),
 copy AS (${lanes.replaceAll('public.veo_event_inbox','pg_temp.kept')} SELECT * FROM due)
 SELECT (SELECT count(*)::int FROM src) AS selected, NOT EXISTS(
    (TABLE src EXCEPT ALL TABLE copy) UNION ALL (TABLE copy EXCEPT ALL TABLE src)
 ) AS same_selection, (
    SELECT count(*)=(SELECT count(*) FROM pg_temp.kept WHERE status<>'done')
       AND count(*) FILTER (WHERE ROW(i.*) IS DISTINCT FROM ROW(k.*))=0
    FROM public.veo_event_inbox i LEFT JOIN LATERAL (
       SELECT * FROM pg_temp.kept x WHERE x.event_key=i.event_key LIMIT 1
    ) k ON true WHERE i.status<>'done'
 ) AS same_pending`;

// Use only the local projection SELECT. Never invoke the manifest writer.
const fields = selectOnly(projection.match(/ WITH records AS MATERIALIZED[\s\S]*?(?= INTO projected,sender_hashes FROM fields;)/)?.[0]);
const project = fields.replace('unnest(p_lines)','unnest(b.lines)') + ' FROM fields';
assert(project.includes('unnest(b.lines)'));
export async function verifySources(db) {
    const {rows:[{claim_body,report_body,eligible}]} = await db.query(`
        SELECT (SELECT prosrc FROM pg_proc WHERE oid='public.veo_claim_events(integer)'::regprocedure) claim_body,
        (SELECT prosrc FROM pg_proc WHERE oid='app_private.veo_project_history(integer,text[])'::regprocedure) report_body,
        (SELECT strpos(prosrc,'veo_lossless_event_retention_v1')>0 AND strpos(prosrc,'veo_fuller_event_archives_v1')>0
            FROM pg_proc WHERE oid='public.veo_event_archive_next(uuid)'::regprocedure) eligible`);
    assert(eligible && claim_body?.trim() && report_body?.trim() &&
        claim.includes(claim_body.replaceAll('\r\n','\n')) && packedProjection.includes(report_body.replaceAll('\r\n','\n')));
}

export const makeShadows = [
    'CREATE TEMP TABLE kept (LIKE public.veo_event_inbox INCLUDING STORAGE INCLUDING COMPRESSION INCLUDING INDEXES) ON COMMIT DROP',
    'CREATE TEMP TABLE replay (LIKE app_private.veo_event_archive_keys INCLUDING INDEXES) ON COMMIT DROP',
    'CREATE TEMP TABLE reports (LIKE app_private.veo_history_reports INCLUDING INDEXES) ON COMMIT DROP'
];

// Approximate packing within each 64-block window and Page. The byte bucket
// leaves room for one maximum-size line at its edge. Count and byte limits
// are verified again on the final groups. No record leaves PostgreSQL.
function partitionSql(retain) {
    return `
WITH band AS MATERIALIZED (
 SELECT i AS original, i.ctid AS pos, (i.ctid::text::point)[0]::int/64 AS win,
    (i.status='done' AND i.last_error IS NULL AND i.lease_until IS NULL
     AND i.received_at<now()-interval '7 days' AND p.veo_tenant_id IS NOT NULL
     AND octet_length(i.event_key) BETWEEN 1 AND 1800 AND octet_length(row_to_json(i)::text)<8192
     AND NOT EXISTS(SELECT FROM public.conversation_export_jobs j WHERE j.page_id=i.page_id AND j.status<>'completed')
    ) IS TRUE AS eligible
 FROM public.veo_event_inbox i LEFT JOIN public.pages p ON p.id=i.page_id
 WHERE i.ctid>=$1::tid AND i.ctid<$2::tid
), retained AS (
 ${retain ? 'INSERT INTO pg_temp.kept SELECT (original).* FROM band WHERE NOT eligible RETURNING 1'
    : 'SELECT 1 FROM band WHERE NOT eligible'}
), candidates AS (
 SELECT pos,win,(original).page_id AS page,row_to_json(original)::text AS line FROM band WHERE eligible
), numbered AS (
 SELECT *, (row_number() OVER w - 1)/250 AS segment,
   sum(octet_length(line)+1) OVER w / 253952 AS part
 FROM candidates WINDOW w AS (PARTITION BY win,page ORDER BY pos)
), batches AS MATERIALIZED (
 SELECT ($3::int + row_number() OVER ())::int AS num, array_agg(line ORDER BY pos) AS lines,
   sum(octet_length(line)+1) AS bytes FROM numbered GROUP BY win,page,segment,part
), keys AS (
 INSERT INTO pg_temp.replay(event_key,archive_number,ordinal)
 SELECT app_private.veo_archive_key(line::jsonb->>'event_key'),num,n-1
 FROM batches CROSS JOIN LATERAL unnest(lines) WITH ORDINALITY AS items(line,n) RETURNING 1
), projected AS (
 INSERT INTO pg_temp.reports(archive_number,events,senders)
 SELECT b.num,h.events,h.senders FROM batches b CROSS JOIN LATERAL (${project}) h(events,senders)
 RETURNING jsonb_array_length(events) AS n
)
SELECT (SELECT count(*)::int FROM band) AS scanned, (SELECT count(*)::int FROM retained) AS kept,
 (SELECT count(*)::int FROM keys) AS moved, (SELECT count(*)::int FROM projected) AS groups,
 (SELECT coalesce(sum(n),0)::int FROM projected) AS reportable,
 coalesce(max(bytes),0)::int AS maxbytes,coalesce(max(cardinality(lines)),0) AS maxrows,
 coalesce(sum(bytes),0)::int AS raw FROM batches`;
}
export const partitionBand = partitionSql(true);
export const archiveBand = partitionSql(false);

export function estimates({database,inbox,heap,primary},packedHeap,packedKey,retained,keys,reports) {
    for(const n of [database,inbox,heap,primary,packedHeap,packedKey,retained,keys,reports])
        assert(Number.isSafeInteger(n) && n>=0);
    assert(database>=inbox && inbox>=heap+primary);
    const compactOnly=database-heap-primary+packedHeap+packedKey;
    const archiveSubtotal=database-inbox+retained+keys+reports;
    return {compactOnly,archiveSubtotal,remainingTo500MB:500000000-archiveSubtotal,
        remainingBelow400MB:399999999-archiveSubtotal};
}

export const measureShadows=`SELECT pg_total_relation_size('pg_temp.kept')::int retained,
        pg_total_relation_size('pg_temp.replay')::int keys,pg_total_relation_size('pg_temp.reports')::int reports,
        (SELECT pg_relation_size(conindid)::int FROM pg_constraint WHERE conrelid='pg_temp.kept'::regclass AND contype='p') AS "retainedPrimary",
        (SELECT count(*)::int FROM pg_temp.replay) AS "replayCount",
        (SELECT count(*)::int FROM pg_temp.reports) AS "reportCount"`;
