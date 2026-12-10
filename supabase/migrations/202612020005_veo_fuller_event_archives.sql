BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='5s';

-- Keep the same 64-block window, eligibility and 250-row output ceiling. A
-- bounded list of tuple locations lets the next file use the fullest Page in
-- that window instead of uploading a tiny file for its first Page.
DO $patch$
DECLARE source text;definition text;needle text;replacement text;
BEGIN
 SELECT prosrc INTO source FROM pg_proc WHERE oid='public.veo_event_archive_next(uuid)'::regprocedure;
 IF strpos(source,'veo_fuller_event_archives_v1')>0 THEN RETURN;END IF;
 needle:=$old$  SELECT jsonb_agg(to_jsonb(s)) INTO items FROM(
   SELECT row_to_json(i)::text record_text,p.veo_tenant_id tenant_id FROM public.veo_event_inbox i
   JOIN public.pages p ON p.id=i.page_id
   WHERE i.ctid>=format('(%s,0)',c.heap_block)::tid AND i.ctid<format('(%s,0)',block_end)::tid
    AND i.status='done' AND i.payload='{}'::jsonb AND i.last_error IS NULL AND i.lease_until IS NULL
    AND i.received_at<clock_timestamp()-interval '7 days' AND p.veo_tenant_id IS NOT NULL
    AND octet_length(i.event_key)<=1800 AND octet_length(row_to_json(i)::text)<8192
    AND NOT EXISTS(SELECT 1 FROM public.conversation_export_jobs j WHERE j.page_id=i.page_id AND j.status<>'completed')
   LIMIT 250
  )s;$old$;
 IF strpos(source,needle)=0 THEN RAISE EXCEPTION 'Archive selection changed; preserve it for review';END IF;
 replacement:=$new$  -- veo_fuller_event_archives_v1: materialize at most 1000 narrow tuple pointers.
  WITH candidates AS MATERIALIZED(
   SELECT i.ctid item_tid,i.page_id,p.veo_tenant_id tenant_id FROM public.veo_event_inbox i
   JOIN public.pages p ON p.id=i.page_id
   WHERE i.ctid>=format('(%s,0)',c.heap_block)::tid AND i.ctid<format('(%s,0)',block_end)::tid
    AND i.status='done' AND i.payload='{}'::jsonb AND i.last_error IS NULL AND i.lease_until IS NULL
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
  )s;$new$;
 definition:=pg_get_functiondef('public.veo_event_archive_next(uuid)'::regprocedure);
 EXECUTE replace(definition,needle,replacement);
END $patch$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('202612020005','Fill completed event archives from one Page using bounded tuple pointers and unchanged eligibility')
ON CONFLICT(version) DO NOTHING;
COMMIT;
