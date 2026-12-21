BEGIN;
SET LOCAL lock_timeout='450ms';
SET LOCAL statement_timeout='8s';

-- The normal seven-day path is unchanged. Only already projected, completed
-- outbound API text copies from the no-worker path may move at six hours.
-- Never run this check on a write, webhook, dashboard query or customer reply.
CREATE FUNCTION app_private.veo_archive_age_ok(i public.veo_event_inbox)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE m jsonb; msg jsonb; fb text; peer text; mid text;
BEGIN
 IF i.received_at < statement_timestamp()-interval '7 days' THEN RETURN true; END IF;
 IF (i.status='done' AND i.attempts=0 AND i.conversation_key IS NULL
     AND i.last_error IS NULL AND i.lease_until IS NULL
     AND i.received_at < statement_timestamp()-interval '6 hours'
     AND i.occurred_at < statement_timestamp()-interval '6 hours'
     AND i.received_at >= timestamptz '2026-12-17 18:00:00+00') IS NOT TRUE
 THEN RETURN false; END IF;
 m:=i.payload#>'{entry,0,messaging,0}'; msg:=m->'message';
 IF (jsonb_typeof(m)='object' AND jsonb_typeof(msg)='object') IS NOT TRUE THEN RETURN false; END IF;
 fb:=m#>>'{sender,id}'; peer:=m#>>'{recipient,id}'; mid:=msg->>'mid';
 IF (i.payload->>'object'='page' AND i.payload#>>'{entry,0,id}'=fb
     AND i.payload->'entry'=jsonb_build_array(i.payload#>'{entry,0}')
     AND i.payload#>'{entry,0,messaging}'=jsonb_build_array(m)
     AND m->'sender'=jsonb_build_object('id',fb)
     AND m->'recipient'=jsonb_build_object('id',peer)
     AND m->'timestamp'=to_jsonb(extract(epoch FROM i.occurred_at)*1000)
     AND msg->>'text' !~* '(lead stage set to|took over this chat|created an order|requested|invoice_id=)'
     AND (i.payload-ARRAY['object','entry'])='{}'::jsonb
     AND ((i.payload#>'{entry,0}')-ARRAY['id','messaging','time'])='{}'::jsonb
     AND (m-ARRAY['sender','recipient','timestamp','message'])='{}'::jsonb
     AND msg->'is_echo'='true'::jsonb AND jsonb_typeof(msg->'text')='string'
     AND (msg-ARRAY['mid','text','app_id','is_echo'])='{}'::jsonb
     AND msg->>'app_id' ~ '^[1-9][0-9]{0,19}$'
     AND mid ~ '^m_[A-Za-z0-9_-]{1,160}$' AND i.event_key=fb||':messaging:'||mid
     AND fb<>peer AND peer ~ '^[1-9][0-9]{0,19}$'
     AND NOT public.veo_event_is_customer_message(i.payload)) IS NOT TRUE
 THEN RETURN false; END IF;
 RETURN EXISTS (SELECT FROM public.pages p JOIN app_private.veo_calendar_messages_compact cal
     ON cal.page_id=p.id WHERE p.id=i.page_id AND p.fb_page_id=fb AND p.veo_enabled
     AND p.veo_tenant_id IS NOT NULL AND cal.outbound AND NOT cal.manual_source
     AND cal.occurred_at=i.occurred_at AND cal.message_id=app_private.veo_calendar_pack_mid(mid)
     AND cal.client_psid=app_private.veo_calendar_pack_psid(peer))
   AND NOT EXISTS(SELECT FROM veo_routing.pages WHERE page_id=i.page_id AND route_writes);
END $$;
REVOKE ALL ON FUNCTION app_private.veo_archive_age_ok(public.veo_event_inbox)
 FROM PUBLIC,anon,authenticated,service_role;

-- Apply identical eligibility on selection, staging and locked source recheck.
DO $patch$
DECLARE f record; def text; body text;
BEGIN
 FOR f IN SELECT * FROM (VALUES
 ('public.veo_event_archive_next(uuid)','d15d13365b6daa72a7ced026c8027215',
  $s$i.received_at<clock_timestamp()-interval '7 days'$s$,'app_private.veo_archive_age_ok(i)'),
 ('public.veo_event_archive_prepare(uuid,uuid,uuid,text[],integer,text)','f326d1643ba6bd4f8fed591ff4978507',
  $s$(r->>'received_at')::timestamptz>=clock_timestamp()-interval '7 days'$s$,
  'NOT app_private.veo_archive_age_ok(jsonb_populate_record(NULL::public.veo_event_inbox,r))'),
 ('public.veo_event_archive_commit(uuid,uuid,text[],text,text)','1f791af0225bbe4b0316b9381c0caaa2',
  $s$r.received_at>=clock_timestamp()-interval '7 days'$s$,'NOT app_private.veo_archive_age_ok(r)')
 ) AS checks(sig,expected,old_part,new_part) LOOP
  SELECT pg_get_functiondef(oid),prosrc INTO STRICT def,body FROM pg_proc WHERE oid=f.sig::regprocedure;
  IF md5(replace(body,chr(13),''))<>f.expected OR array_length(string_to_array(def,f.old_part),1)<>2
  THEN RAISE EXCEPTION 'Unexpected archive definition %',f.sig; END IF;
  EXECUTE replace(replace(def,f.old_part,f.new_part),'Only completed events older than seven days are eligible',
      'Completed event does not meet archive age and reporting requirements');
 END LOOP;
END $patch$;
COMMIT;
