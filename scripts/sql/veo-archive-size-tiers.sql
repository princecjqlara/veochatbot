-- Read-only cross-window estimate. Group only within the same Page.
-- Bytes include the newline. Never return event content or identifiers.
BEGIN READ ONLY;
SET LOCAL timezone='UTC';
SET LOCAL statement_timeout='35s';
SET LOCAL jit=off;
SET LOCAL max_parallel_workers_per_gather=0;
SET LOCAL work_mem='2MB';
WITH candidate AS MATERIALIZED (
 SELECT i.page_id,octet_length(row_to_json(i)::text)+1 AS bytes
 FROM public.veo_event_inbox i JOIN public.pages p ON p.id=i.page_id
 WHERE i.status='done' AND i.last_error IS NULL AND i.lease_until IS NULL
 AND i.received_at<now()-interval '7 days' AND p.veo_tenant_id IS NOT NULL AND octet_length(i.event_key) BETWEEN 1 AND 1800
 AND NOT EXISTS(SELECT FROM public.conversation_export_jobs j WHERE j.page_id=i.page_id AND j.status<>'completed')
), bins AS (
 SELECT page_id,CASE WHEN bytes<=1048 THEN 250 WHEN bytes<=1310 THEN 200 WHEN bytes<=1638 THEN 160
 WHEN bytes<=2048 THEN 128 WHEN bytes<=2621 THEN 100 WHEN bytes<=4096 THEN 64 ELSE 32 END AS capacity,
 count(*) AS n,sum(bytes) AS raw
 FROM candidate WHERE bytes<=8192 GROUP BY 1,2
) SELECT capacity,sum(n)::int rows,sum(ceil(n::numeric/capacity))::int groups,sum(raw)::int raw
FROM bins GROUP BY 1 ORDER BY 1 DESC;
ROLLBACK;
