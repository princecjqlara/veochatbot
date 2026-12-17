BEGIN;
SET LOCAL lock_timeout='500ms';

-- Only plain API text echoes whose replay would have no effect. Keep the
-- full signed event body, exact key and existing calendar trigger. All
-- unknown formats and all conversations with pending work use the worker.
CREATE FUNCTION app_private.veo_echo_needs_no_worker(pg uuid,fb text,k text,stamp timestamptz,body jsonb)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE e jsonb:=body#>'{entry,0}'; m jsonb:=e#>'{messaging,0}';
 msg jsonb:=m->'message'; peer text:=m#>>'{recipient,id}'; mid text:=msg->>'mid';
BEGIN
 IF (jsonb_typeof(msg)='object' AND msg->'is_echo'='true'::jsonb
   AND jsonb_typeof(msg->'text')='string' AND length(msg->>'text') BETWEEN 1 AND 2000
   AND jsonb_typeof(msg->'app_id') IN ('number','string') AND msg->>'app_id' ~ '^[1-9][0-9]{0,19}$'
   AND jsonb_typeof(msg->'mid')='string' AND mid ~ '^m_[A-Za-z0-9_-]{1,160}$'
   AND (msg-ARRAY['app_id','mid','text','is_echo'])='{}'::jsonb
   AND body=jsonb_build_object('object','page','entry',jsonb_build_array(e))
   AND e->'messaging'=jsonb_build_array(m) AND (e-ARRAY['id','messaging','time'])='{}'::jsonb
   AND e->'id'=to_jsonb(fb) AND fb ~ '^[1-9][0-9]{0,19}$'
   AND k=fb||':messaging:'||mid AND peer ~ '^[1-9][0-9]{0,19}$' AND peer<>fb
   AND m->'sender'=jsonb_build_object('id',fb) AND m->'recipient'=jsonb_build_object('id',peer)
   AND (m-ARRAY['sender','recipient','timestamp','message'])='{}'::jsonb
   AND m->'timestamp'=to_jsonb(extract(epoch FROM stamp)*1000)
   AND stamp BETWEEN now()-interval '1 day' AND now()+interval '1 minute'
   AND msg->>'text' !~* '(lead stage set to|took over this chat|created an order|requested|invoice_id=)'
   AND NOT public.veo_event_is_customer_message(body)) IS NOT TRUE THEN RETURN false; END IF;
 RETURN EXISTS(SELECT FROM app_private.veo_calendar_compact_control WHERE singleton AND phase IN ('live','retired'))
   AND NOT EXISTS(SELECT FROM veo_routing.pages WHERE page_id=pg AND route_writes)
   AND NOT EXISTS(SELECT FROM public.veo_event_inbox WHERE conversation_key=pg::text||':'||peer AND status<>'done')
   AND NOT EXISTS(SELECT FROM public.workflow_automations WHERE page_id=pg AND enabled AND page_stop_code IS NOT NULL)
   AND NOT EXISTS(SELECT FROM public.outbound_message_events WHERE page_id=pg AND message_id=mid)
   AND NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE page_id=pg AND status<>'completed')
   AND EXISTS(SELECT FROM public.contacts c WHERE c.page_id=pg AND c.psid=peer
       AND NOT EXISTS(SELECT FROM public.contact_conversion_cache f WHERE f.page_id=pg AND f.contact_id=c.id));
END $$;
REVOKE ALL ON FUNCTION app_private.veo_echo_needs_no_worker(uuid,text,text,timestamptz,jsonb)
 FROM PUBLIC,anon,authenticated,service_role;

-- Keep the admission, routing, identifier lock and archive replay guards
-- before this branch. Confirm the calendar projection before committing.
DO $patch$
DECLARE def text; anchor text:=' PERFORM veo_capture_inbound_contact(pg,p_at,p_payload);';
BEGIN
 def:=pg_get_functiondef('public.veo_ingest_event(text,text,timestamptz,jsonb)'::regprocedure);
 IF strpos(def,anchor)=0 OR strpos(def,'veo_routing.calendar_replay(p_key)')=0
    OR strpos(def,'veo_event_archive_keys')=0 OR strpos(def,'veo_echo_needs_no_worker')>0
 THEN RAISE EXCEPTION 'Unexpected ingestion definition'; END IF;
 EXECUTE replace(def,anchor,$branch$
 IF p_payload#>'{entry,0,messaging,0,message,is_echo}'='true'::jsonb
    AND app_private.veo_echo_needs_no_worker(pg,p_fb_page,p_key,p_at,p_payload) THEN
  INSERT INTO public.veo_event_inbox(event_key,page_id,occurred_at,payload,status)
  VALUES(p_key,pg,p_at,p_payload,'done') ON CONFLICT DO NOTHING;
  IF FOUND AND NOT EXISTS(SELECT FROM app_private.veo_calendar_messages_compact cal
    WHERE cal.page_id=pg AND cal.occurred_at=p_at AND cal.outbound AND NOT cal.manual_source
      AND cal.message_id=app_private.veo_calendar_pack_mid(p_payload#>>'{entry,0,messaging,0,message,mid}')
      AND cal.client_psid=app_private.veo_calendar_pack_psid(p_payload#>>'{entry,0,messaging,0,recipient,id}'))
  THEN
   UPDATE public.veo_event_inbox SET status='queued' WHERE event_key=p_key AND page_id=pg;
  END IF;
  RETURN true;
 END IF;
$branch$||anchor);
END $patch$;

-- A webhook still wakes the worker after persistence. If this installation
-- uses only Core and no conversation can advance, avoid an empty lease,
-- capacity read, claim and release. Routed queues keep the original behavior.
DO $patch$
DECLARE def text; anchor text:=' WITH claimed AS(';
BEGIN
 def:=pg_get_functiondef('public.veo_claim_background_job(text,uuid)'::regprocedure);
 IF strpos(def,anchor)=0 OR strpos(def,'''event-drain''')=0
   OR strpos(def,'veo_calendar_compact_control')>0 THEN RAISE EXCEPTION 'Unexpected background lease'; END IF;
 EXECUTE replace(def,anchor,$branch$
 IF p_job='event-drain'
   AND EXISTS(SELECT FROM app_private.veo_calendar_compact_control WHERE singleton AND phase IN ('live','retired'))
   AND NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
   AND NOT EXISTS(SELECT FROM veo_routing.tickets)
   AND NOT EXISTS(SELECT FROM veo_routing.messages)
   AND NOT EXISTS(
    SELECT FROM public.veo_event_inbox i
    WHERE i.status<>'done' AND i.next_attempt_at<=statement_timestamp()
     AND (i.status='queued' OR (i.status='processing' AND i.lease_until<=statement_timestamp()))
     AND NOT EXISTS(SELECT FROM public.veo_event_inbox older
       WHERE older.status<>'done' AND older.conversation_key=i.conversation_key
       AND (older.received_at,older.event_key)<(i.received_at,i.event_key))
   ) THEN RETURN false; END IF;
$branch$||anchor);
END $patch$;
COMMIT;
