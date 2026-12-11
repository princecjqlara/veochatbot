BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';

-- Duplicate delivery must not rewrite contact projections before discovering
-- that the event has already been accepted. Use the archiver's exact same
-- per-identity lock so a concurrent retirement cannot hide the accepted key.
CREATE OR REPLACE FUNCTION public.veo_ingest_event(p_fb_page text,p_key text,p_at timestamptz,p_payload jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE pg uuid;
BEGIN
 SELECT p.id INTO pg FROM pages p JOIN veo_tenants t ON t.id=p.veo_tenant_id
 WHERE p.fb_page_id=p_fb_page AND p.veo_enabled AND t.launch_at IS NOT NULL AND p_at>=t.launch_at;
 IF pg IS NULL THEN RETURN false;END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('veo-event-identity:'||p_key,0));
 IF EXISTS(SELECT 1 FROM veo_event_inbox i WHERE i.event_key=p_key AND i.page_id=pg)
 OR EXISTS(SELECT 1 FROM app_private.veo_event_archive_keys k
   JOIN app_private.veo_event_archives a ON a.archive_number=k.archive_number
   WHERE k.event_key=app_private.veo_archive_key(p_key) AND a.page_id=pg AND a.state='committed')
 THEN RETURN true;END IF;
 PERFORM veo_capture_inbound_contact(pg,p_at,p_payload);
 INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,payload)
 VALUES(p_key,pg,p_at,p_payload) ON CONFLICT DO NOTHING;
 RETURN true;
END $$;

-- One bounded transaction per delivery chunk avoids a network round-trip per
-- event. Lock keys consistently, then retain source order for contact capture;
-- sorting the capture calls could change a contact's first interaction time.
CREATE FUNCTION public.veo_ingest_events(p_events jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET lock_timeout='1s' AS $$
DECLARE item jsonb;identity text;accepted integer:=0;ignored integer:=0;
BEGIN
 IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events)>50
 THEN RAISE EXCEPTION 'Expected at most fifty webhook events' USING ERRCODE='22023';END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(p_events) LOOP
  IF jsonb_typeof(item) IS DISTINCT FROM 'object' OR coalesce(item->>'p_key','')=''
   OR coalesce(item->>'p_fb_page','')='' OR item->>'p_at' IS NULL OR jsonb_typeof(item->'p_payload') IS DISTINCT FROM 'object'
  THEN RAISE EXCEPTION 'Invalid webhook event' USING ERRCODE='22023';END IF;
 END LOOP;
 FOR identity IN SELECT DISTINCT value->>'p_key' FROM jsonb_array_elements(p_events) ORDER BY 1 LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('veo-event-identity:'||identity,0));
 END LOOP;
 FOR item IN SELECT value FROM jsonb_array_elements(p_events) WITH ORDINALITY AS entries(value,position) ORDER BY position LOOP
  IF public.veo_ingest_event(item->>'p_fb_page',item->>'p_key',(item->>'p_at')::timestamptz,item->'p_payload')
  THEN accepted:=accepted+1;ELSE ignored:=ignored+1;END IF;
 END LOOP;
 RETURN jsonb_build_object('accepted',accepted,'ignored',ignored);
END $$;
REVOKE ALL ON FUNCTION public.veo_ingest_events(jsonb),public.veo_ingest_event(text,text,timestamptz,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_ingest_events(jsonb),public.veo_ingest_event(text,text,timestamptz,jsonb) TO service_role;
COMMIT;
