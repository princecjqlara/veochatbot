BEGIN;
SET LOCAL lock_timeout='1s';

-- The primary key is also the replay guard for Facebook deliveries.
CREATE TABLE app_private.veo_calendar_archived_keys(
 page_id uuid NOT NULL, message_id bytea NOT NULL, archive_id uuid NOT NULL,
 PRIMARY KEY(page_id,message_id)
);
REVOKE ALL ON app_private.veo_calendar_archived_keys FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE app_private.veo_calendar_archived_keys ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION app_private.veo_calendar_skip_archived() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.page_id::text||encode(NEW.message_id,'hex'),81));
 IF EXISTS(SELECT 1 FROM app_private.veo_calendar_archived_keys k
   WHERE (k.page_id,k.message_id)=(NEW.page_id,NEW.message_id)) THEN RETURN NULL; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER veo_calendar_skip_archived BEFORE INSERT ON app_private.veo_calendar_messages_compact
FOR EACH ROW EXECUTE FUNCTION app_private.veo_calendar_skip_archived();

CREATE FUNCTION public.veo_head_calendar_batch(p_actor uuid,p_page uuid,p_archive uuid DEFAULT NULL,p_rows jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE packet jsonb; item app_private.veo_calendar_messages_compact; moved integer:=0; entry jsonb;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.veo_tenants t JOIN public.pages p ON p.veo_tenant_id=t.id
   WHERE p.id=p_page AND t.owner_id=p_actor AND public.veo_can_page(p_actor,p_page))
 THEN RAISE EXCEPTION 'Head page access required' USING ERRCODE='42501';END IF;
 PERFORM app_private.veo_archive_capacity();
 IF p_rows IS NULL AND p_archive IS NULL THEN
   SELECT jsonb_agg(to_jsonb(b) ORDER BY occurred_at,message_id) INTO packet FROM (
     SELECT * FROM app_private.veo_calendar_messages_compact c
     WHERE c.page_id=p_page AND c.occurred_at<now()-interval '30 days' AND NOT c.manual_source
     ORDER BY c.occurred_at,c.message_id LIMIT 100
   ) b;
   RETURN coalesce(packet,'[]'::jsonb);
 END IF;
 IF p_archive IS NULL OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 100
 THEN RAISE EXCEPTION 'Invalid calendar archive';END IF;
 FOR entry IN SELECT value FROM jsonb_array_elements(p_rows) ORDER BY value->>'message_id' LOOP
   item:=jsonb_populate_record(NULL::app_private.veo_calendar_messages_compact,entry);
   IF item.page_id IS DISTINCT FROM p_page OR item.manual_source IS DISTINCT FROM false OR item.occurred_at>=now()-interval '30 days'
   THEN RAISE EXCEPTION 'Calendar archive changed';END IF;
   PERFORM pg_advisory_xact_lock(hashtextextended(p_page::text||encode(item.message_id,'hex'),81));
   IF EXISTS(SELECT 1 FROM app_private.veo_calendar_archived_keys k WHERE (k.page_id,k.message_id)=(p_page,item.message_id) AND k.archive_id=p_archive)
   THEN CONTINUE;END IF;
   DELETE FROM app_private.veo_calendar_messages_compact c WHERE (c.page_id,c.message_id)=(p_page,item.message_id) AND to_jsonb(c)=entry;
   IF NOT FOUND THEN RAISE EXCEPTION 'Calendar archive changed' USING ERRCODE='PVA01';END IF;
   INSERT INTO app_private.veo_calendar_archived_keys VALUES(p_page,item.message_id,p_archive);
   moved:=moved+1;
 END LOOP;
 RETURN to_jsonb(moved);
END $$;
REVOKE ALL ON FUNCTION public.veo_head_calendar_batch(uuid,uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_head_calendar_batch(uuid,uuid,uuid,jsonb) TO service_role;
COMMIT;
