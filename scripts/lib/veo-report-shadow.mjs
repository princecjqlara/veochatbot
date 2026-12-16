import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// Use migration 014 codecs on temporary keys only. Keep the production
// functions and the operational archive tables untouched throughout.
const sql=readFileSync(new URL('../../supabase/migrations/202612150014_veo_compact_history_reports.sql',import.meta.url),'utf8').replaceAll('\r\n','\n');
export const setupReportShadow=[
    'CREATE TEMP TABLE reduced (LIKE app_private.veo_history_reports INCLUDING INDEXES) ON COMMIT DROP',
    `CREATE FUNCTION pg_temp.veo_history_ids(num integer) RETURNS bytea[]
     LANGUAGE sql STABLE STRICT SET search_path=pg_catalog AS $$
      SELECT array_agg(k.event_key ORDER BY k.ordinal)
      FROM pg_temp.replay k WHERE k.archive_number=num
      HAVING min(k.ordinal)=0 AND max(k.ordinal)=count(*)-1
     $$`,
    ...['pack','expand'].map(name=>{
        const start=sql.indexOf('CREATE FUNCTION app_private.veo_history_'+name+'(');
        const end=sql.indexOf('END $$;',start);
        assert(start>=0 && end>start);
        return sql.slice(start,end+7).replace('CREATE FUNCTION app_private.','CREATE FUNCTION pg_temp.')
            .replaceAll('app_private.veo_history_ids(', 'pg_temp.veo_history_ids(');
    })
];
export const packRange=`WITH packed AS MATERIALIZED (
 SELECT archive_number,senders,events,pg_temp.veo_history_pack(archive_number,events) v
 FROM pg_temp.reports WHERE archive_number BETWEEN $1 AND $2
)
INSERT INTO pg_temp.reduced(archive_number,senders,events,report_hash)
 SELECT archive_number,senders,v,
   CASE WHEN events<>v THEN sha256(convert_to(events::text,'UTF8')) END
 FROM packed ORDER BY archive_number`;
export const compareRange=`SELECT count(*)::int AS groups,
 count(*) FILTER(WHERE o.senders IS DISTINCT FROM r.senders OR
 o.events IS DISTINCT FROM pg_temp.veo_history_expand(r.archive_number,r.events,r.report_hash))::int AS mismatches,
 coalesce(sum((SELECT count(*) FROM jsonb_array_elements(r.events) e WHERE e ? 'slot')),0)::int AS reused
 FROM pg_temp.reduced r JOIN pg_temp.reports o USING(archive_number)
 WHERE r.archive_number BETWEEN $1 AND $2`;
