BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='5s';

-- Keep the worker lease, staged recovery, export guard and exact commit
-- comparison. The scan moves on only when the entire window is empty.
DO $patch$
DECLARE def text; old_part text; new_part text;
BEGIN
 def:=pg_get_functiondef('public.veo_event_archive_next(uuid)'::regprocedure);
 old_part:=$old$  block_end:=least(c.heap_block+64,blocks);
  -- veo_fuller_event_archives_v1: materialize at most 1000 narrow tuple pointers.
  WITH candidates AS MATERIALIZED(
   SELECT i.ctid item_tid,i.page_id,p.veo_tenant_id tenant_id FROM public.veo_event_inbox i
   JOIN public.pages p ON p.id=i.page_id
   WHERE i.ctid>=format('(%s,0)',c.heap_block)::tid AND i.ctid<format('(%s,0)',block_end)::tid
    AND i.status='done' /* veo_lossless_event_retention_v1 */ AND i.last_error IS NULL AND i.lease_until IS NULL
    AND i.received_at<clock_timestamp()-interval '7 days' AND p.veo_tenant_id IS NOT NULL
    AND octet_length(i.event_key)<=1800 AND octet_length(row_to_json(i)::text)<8192
    AND NOT EXISTS(SELECT 1 FROM public.conversation_export_jobs j WHERE j.page_id=i.page_id AND j.status<>'completed')
   LIMIT 1000
  ),chosen AS(
   SELECT page_id FROM candidates GROUP BY page_id ORDER BY count(*) DESC,page_id LIMIT 1
  )
  SELECT jsonb_agg(to_jsonb(s)) INTO items FROM(
   SELECT row_to_json(i)::text record_text,candidate.tenant_id
   FROM candidates candidate JOIN chosen ON chosen.page_id=candidate.page_id
   CROSS JOIN LATERAL(SELECT * FROM public.veo_event_inbox exact_row WHERE exact_row.ctid=candidate.item_tid OFFSET 0)i
   LIMIT 250
  )s;$old$;
 IF strpos(def,old_part)=0 OR strpos(def,'veo_archive_worker(p_token)')=0 OR strpos(def,'veo_archive_capacity()')=0
 THEN RAISE EXCEPTION 'Archive selector changed'; END IF;
 new_part:=$new$  block_end:=least(c.heap_block+512,blocks);
  -- veo_fuller_event_archives_v1, veo_dense_batches_v1. Include each newline.
  WITH candidates AS MATERIALIZED(
   SELECT i.ctid item_tid,i.page_id,p.veo_tenant_id tenant_id,octet_length(row_to_json(i)::text)+1 AS bytes
   FROM public.veo_event_inbox i JOIN public.pages p ON p.id=i.page_id
   WHERE i.ctid>=format('(%s,0)',c.heap_block)::tid AND i.ctid<format('(%s,0)',block_end)::tid
    AND i.status='done' /* veo_lossless_event_retention_v1 */ AND i.last_error IS NULL AND i.lease_until IS NULL
    AND i.received_at<clock_timestamp()-interval '7 days' AND p.veo_tenant_id IS NOT NULL
    AND octet_length(i.event_key) BETWEEN 1 AND 1800
    AND NOT EXISTS(SELECT 1 FROM public.conversation_export_jobs j WHERE j.page_id=i.page_id AND j.status<>'completed')
    AND octet_length(row_to_json(i)::text)<8192
   LIMIT 4096
  ),chosen AS(
   SELECT page_id FROM candidates GROUP BY page_id ORDER BY count(*) DESC,page_id LIMIT 1
  ), ranked AS MATERIALIZED(
   SELECT item_tid,tenant_id,sum(bytes) OVER (ORDER BY bytes,item_tid ROWS UNBOUNDED PRECEDING) AS used
   FROM candidates JOIN chosen USING(page_id) ORDER BY bytes,item_tid LIMIT 250
  )
  SELECT jsonb_agg(to_jsonb(s) ORDER BY r.item_tid) INTO items
  FROM ranked r CROSS JOIN LATERAL(
    SELECT row_to_json(i)::text record_text,r.tenant_id
    FROM public.veo_event_inbox i WHERE i.ctid=r.item_tid OFFSET 0
  )s WHERE r.used<=262144;$new$;
 EXECUTE replace(def,old_part,new_part);
END $patch$;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612150015','Pack bounded single Page archive groups by exact serialized bytes');
COMMIT;
