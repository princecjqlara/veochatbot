BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='45s';
SET LOCAL maintenance_work_mem='8MB';
SET LOCAL max_parallel_maintenance_workers=0;

-- Empty legacy envelopes are deliberately absent from this index.
CREATE INDEX veo_calendar_history_time ON app_private.veo_calendar_messages_compact(page_id,occurred_at)
 WHERE history_evidence IS NOT NULL;

-- Preserve the existing archive, routed inbox and lane formats. The original
-- unbounded reference reader remains available for parity and recovery.
DO $patch$
DECLARE def text:=pg_get_functiondef('app_private.veo_report_history(uuid,timestamptz,timestamptz,timestamptz)'::regprocedure);
BEGIN
 IF strpos(def,'veo_routing.cold_records')=0 OR strpos(def,'veo_history_expand')=0 THEN
   RAISE EXCEPTION 'Unexpected history sources';
 END IF;
 EXECUTE replace(replace(def,'app_private.veo_report_history(','app_private.veo_unlinked_history('),
    'veo_routing.cold_records','veo_routing.lane_records');
END $patch$;
REVOKE ALL ON FUNCTION app_private.veo_unlinked_history(uuid,timestamptz,timestamptz,timestamptz)
 FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app_private.veo_history_window(pg uuid,cutoff timestamptz,lower_at timestamptz,
    upper_at timestamptz,after_key text)
RETURNS TABLE(event_key text,occurred_at timestamptz,msgs jsonb)
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 WITH first_rows AS MATERIALIZED (
    SELECT c.message_id,c.occurred_at
    FROM app_private.veo_calendar_messages_compact c
    WHERE c.page_id=pg AND c.history_evidence IS NOT NULL AND c.history_received<=cutoff
      AND c.occurred_at BETWEEN lower_at AND upper_at
      AND (after_key IS NULL OR c.occurred_at>lower_at OR
          (SELECT p.fb_page_id FROM public.pages p WHERE p.id=pg)||':messaging:'||
           app_private.veo_calendar_unpack_mid(c.message_id)>after_key)
    -- Resolve the full key order at the timestamp boundary before trimming.
    ORDER BY c.occurred_at FETCH FIRST 251 ROWS WITH TIES
 ), candidates AS (
    SELECT h.event_key,h.occurred_at,h.msgs FROM app_private.veo_unlinked_history(pg,cutoff,lower_at,upper_at) h
     WHERE after_key IS NULL OR (h.occurred_at,h.event_key)>(lower_at,after_key)
    UNION ALL
    SELECT r.event_key,r.occurred_at,jsonb_build_array(jsonb_build_object(
        's',CASE WHEN r.outbound THEN r.fb_page_id ELSE r.psid END,
        'r',CASE WHEN r.outbound THEN r.psid ELSE r.fb_page_id END,'route',r.route))
    FROM first_rows f CROSS JOIN LATERAL (
        SELECT * FROM veo_routing.calendar_records m WHERE m.page_id=pg AND m.message_id=f.message_id OFFSET 0
    ) r
 )
 SELECT c.* FROM candidates c ORDER BY c.occurred_at,c.event_key LIMIT 251
$$;
REVOKE ALL ON FUNCTION app_private.veo_history_window(uuid,timestamptz,timestamptz,timestamptz,text)
 FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE def text:=pg_get_functiondef('public.veo_export_history(uuid,uuid)'::regprocedure);
 anchor text:='FROM messages CROSS JOIN LATERAL jsonb_array_elements(msgs) v)';
BEGIN
 IF strpos(def,anchor)=0 OR strpos(def,'claim_token=p_claim')=0 OR strpos(def,'public.veo_can_page')=0
 OR strpos(def,'FROM live))')=0 OR strpos(def,'veo_report_history(j.page_id,j.created_at,coalesce')=0
 OR strpos(def,'veo_report_history(j.page_id,j.created_at) h')=0 THEN RAISE EXCEPTION 'Export contract changed'; END IF;
 def:=replace(def,'veo_report_history(j.page_id,j.created_at,coalesce','veo_history_window(j.page_id,j.created_at,coalesce');
 def:=replace(def,'FROM live))','FROM live),last_key)');
 def:=replace(def,'veo_report_history(j.page_id,j.created_at) h','veo_unlinked_history(j.page_id,j.created_at) h');
 -- Count distinct clients using compact identities. Avoid building every
 -- historical route again on the final checkpoint.
 EXECUTE replace(def,anchor,$sql$FROM messages CROSS JOIN LATERAL jsonb_array_elements(msgs) v
    UNION ALL SELECT DISTINCT app_private.veo_calendar_unpack_psid(w.client_psid)
    FROM (SELECT DISTINCT client_psid FROM app_private.veo_calendar_messages_compact
          WHERE page_id=j.page_id AND history_evidence IS NOT NULL AND history_received<=j.created_at) w)$sql$);
END $patch$;
NOTIFY pgrst,'reload schema';
COMMIT;
