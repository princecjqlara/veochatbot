BEGIN;
SET LOCAL lock_timeout='500ms';
-- Private predicate for supervised reconciliation and future worker batches.
-- Only a single ordinary Page API echo with no outstanding downstream work.
CREATE FUNCTION app_private.veo_plain_page_echo(i public.veo_event_inbox,fb text)
 RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(
   i.status='queued' AND i.attempts=0 AND i.last_error IS NULL AND i.lease_until IS NULL
   AND i.next_attempt_at<=now() AND i.received_at<now()-interval '7 days'
   AND i.occurred_at<now()-interval '7 days' AND i.occurred_at>='2000-01-01'::timestamptz
   AND i.payload->>'object'='page' AND i.payload->'entry'=jsonb_build_array(e)
   AND e->'id'=to_jsonb(fb) AND e->'messaging'=jsonb_build_array(m)
   AND (e-ARRAY['id','messaging','time'])='{}'::jsonb
   AND (m-ARRAY['sender','recipient','timestamp','message'])='{}'::jsonb
   AND m#>'{sender,id}'=to_jsonb(fb) AND m#>'{message,is_echo}'='true'::jsonb
   AND m#>>'{message,app_id}' ~ '^[1-9][0-9]{0,19}$'
   AND m#>>'{recipient,id}' ~ '^[1-9][0-9]{0,19}$'
   AND jsonb_typeof(m#>'{recipient,id}')='string' AND m#>>'{recipient,id}'<>fb
   AND m#>>'{message,mid}' ~ '^m_[A-Za-z0-9_-]+$'
   AND i.event_key=fb||':messaging:'||(m#>>'{message,mid}')
   AND i.conversation_key=i.page_id::text||':'||(m#>>'{recipient,id}')
   AND m->'timestamp'=to_jsonb(extract(epoch FROM i.occurred_at)*1000)
   AND NOT public.veo_event_is_customer_message(i.payload)
   AND coalesce(m#>>'{message,text}','') !~* '(lead stage set to|took over this chat|created an order|requested|invoice_id=)'
   AND NOT (m->'message' ?| ARRAY['is_deleted','is_unsupported','quick_reply','referral','reply_to'])
   AND octet_length(i.event_key)<=1800 AND octet_length(row_to_json(i)::text)<8192
 ,false) FROM (SELECT i.payload#>'{entry,0}' e,i.payload#>'{entry,0,messaging,0}' m) body
$$;
REVOKE ALL ON FUNCTION app_private.veo_plain_page_echo(public.veo_event_inbox,text) FROM PUBLIC,anon,authenticated,service_role;

-- Process only a contiguous eligible prefix of each conversation, even when
-- multiple older messages share a timestamp. The cursor never skips a blocker.
CREATE FUNCTION app_private.veo_echo_review(after_lane text,scan_limit integer)
 RETURNS TABLE(k text,lane text,can_finish boolean)
 LANGUAGE sql STABLE SET search_path=pg_catalog SET jit=off AS $$
 WITH pending AS MATERIALIZED (
   SELECT i.event_key,i.conversation_key,i.received_at,i.page_id,i.occurred_at,
    i.payload#>>'{entry,0,messaging,0,recipient,id}' psid,
    i.payload#>>'{entry,0,messaging,0,message,mid}' mid,
    p.veo_enabled AND p.veo_tenant_id IS NOT NULL AND app_private.veo_plain_page_echo(i,p.fb_page_id) AS eligible
   FROM public.veo_event_inbox i LEFT JOIN public.pages p ON p.id=i.page_id
   WHERE i.status<>'done' AND i.conversation_key>coalesce(after_lane,'')
   ORDER BY i.conversation_key,i.received_at,i.event_key LIMIT greatest(1,least(scan_limit,2000))
 ), verified AS MATERIALIZED (
   SELECT q.*,coalesce(q.eligible AND c.id IS NOT NULL AND cal.ok IS TRUE
     AND NOT EXISTS(SELECT FROM public.workflow_automations a WHERE a.page_id=q.page_id AND a.enabled AND a.page_stop_code IS NOT NULL)
     AND NOT EXISTS(SELECT FROM public.contact_conversion_cache f WHERE f.page_id=q.page_id AND f.contact_id=c.id)
     AND NOT EXISTS(SELECT FROM public.outbound_message_events o WHERE o.page_id=q.page_id AND o.message_id=q.mid AND o.source_type='manual')
     AND NOT EXISTS(SELECT FROM public.conversation_export_jobs j WHERE j.page_id=q.page_id AND j.status<>'completed')
     AND NOT EXISTS(SELECT FROM app_private.veo_event_archive_keys a WHERE a.event_key=app_private.veo_archive_key(q.event_key)),
     false) AS ok
   FROM pending q LEFT JOIN public.contacts c ON c.page_id=q.page_id AND c.psid=q.psid
   LEFT JOIN LATERAL (SELECT true ok FROM app_private.veo_calendar_messages_compact m
       WHERE q.eligible AND m.page_id=q.page_id AND m.message_id=app_private.veo_calendar_pack_mid(q.mid)
        AND m.client_psid=app_private.veo_calendar_pack_psid(q.psid) AND m.occurred_at=q.occurred_at
        AND m.outbound AND NOT m.manual_source LIMIT 1) cal ON true
 )
 SELECT event_key,conversation_key,bool_and(ok) OVER(PARTITION BY conversation_key ORDER BY received_at,event_key ROWS UNBOUNDED PRECEDING)
 FROM verified ORDER BY conversation_key,received_at,event_key
$$;
REVOKE ALL ON FUNCTION app_private.veo_echo_review(text,integer) FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612150013','Review old Page API echoes without outbound or customer side effects');
COMMIT;
