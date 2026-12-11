BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='8s';

-- Avoid materializing every pending conversation on every drain. Probe the
-- indexed customer-message lanes, then fill any remaining slots by FIFO order.
-- Eligibility, per-lane ordering, retry timing, leases and the 20-row bound stay
-- identical to the existing claimant.
DO $preflight$
BEGIN
 IF to_regprocedure('public.veo_event_is_customer_message(jsonb)') IS NULL
  OR to_regclass('public.veo_events_waiting_customers') IS NULL
  OR to_regclass('public.veo_events_conversation_pending') IS NULL
  OR NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid='public.veo_claim_events(integer)'::regprocedure AND prosecdef)
  OR NOT has_function_privilege('service_role','public.veo_claim_events(integer)','EXECUTE') THEN
  RAISE EXCEPTION 'Event claim indexes, classifier, or function authority differ';
 END IF;
END
$preflight$;

CREATE OR REPLACE FUNCTION public.veo_claim_events(p_limit integer DEFAULT 10)
RETURNS SETOF public.veo_event_inbox
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=public,pg_temp
SET statement_timeout='5s'
AS $function$
DECLARE claim_limit integer:=greatest(0,least(p_limit,20));
BEGIN
 RETURN QUERY
 WITH customer_due AS MATERIALIZED(
  SELECT i.event_key,i.received_at
  FROM public.veo_event_inbox i
  JOIN public.pages p ON p.id=i.page_id AND p.veo_enabled
  WHERE (i.status='queued' OR(i.status='processing' AND i.lease_until<now()))
   AND i.next_attempt_at<=now()
   AND EXISTS(
    SELECT 1 FROM public.veo_event_inbox customer
    WHERE customer.conversation_key=i.conversation_key
     AND customer.status<>'done'
     AND public.veo_event_is_customer_message(customer.payload)
   )
   AND NOT EXISTS(
    SELECT 1 FROM public.veo_event_inbox earlier
    WHERE earlier.conversation_key=i.conversation_key AND earlier.status<>'done'
     AND(earlier.received_at,earlier.event_key)<(i.received_at,i.event_key)
   )
  ORDER BY i.received_at,i.event_key
  LIMIT claim_limit FOR UPDATE OF i SKIP LOCKED
 ),other_due AS MATERIALIZED(
  SELECT i.event_key,i.received_at
  FROM public.veo_event_inbox i
  JOIN public.pages p ON p.id=i.page_id AND p.veo_enabled
  WHERE (i.status='queued' OR(i.status='processing' AND i.lease_until<now()))
   AND i.next_attempt_at<=now()
   AND NOT EXISTS(
    SELECT 1 FROM public.veo_event_inbox customer
    WHERE customer.conversation_key=i.conversation_key
     AND customer.status<>'done'
     AND public.veo_event_is_customer_message(customer.payload)
   )
   AND NOT EXISTS(
    SELECT 1 FROM public.veo_event_inbox earlier
    WHERE earlier.conversation_key=i.conversation_key AND earlier.status<>'done'
     AND(earlier.received_at,earlier.event_key)<(i.received_at,i.event_key)
   )
  ORDER BY i.received_at,i.event_key
  LIMIT greatest(0,claim_limit-(SELECT count(*) FROM customer_due))
  FOR UPDATE OF i SKIP LOCKED
 ),due AS(
  SELECT event_key FROM customer_due
  UNION ALL
  SELECT event_key FROM other_due
 )
 UPDATE public.veo_event_inbox i
 SET status='processing',attempts=i.attempts+1,lease_until=now()+interval '5 minutes'
 FROM due WHERE i.event_key=due.event_key
 RETURNING i.*;
END
$function$;

REVOKE ALL ON FUNCTION public.veo_claim_events(integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_claim_events(integer) TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('202612080001','Bound event claims to indexed priority and FIFO candidate lanes')
ON CONFLICT(version) DO NOTHING;
NOTIFY pgrst,'reload schema';
COMMIT;
