BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='10s';

-- A ticket can be completed after the export begins. Publication, rather
-- than completion, establishes the stable report timestamp.
CREATE VIEW veo_routing.report_messages AS
SELECT m.event_key,m.occurred_at,m.received_at,m.outbound,m.evidence,l.psid,l.page_id,p.fb_page_id,
 CASE WHEN m.has_mid THEN substring(m.event_key FROM length(split_part(m.event_key,':',1))
   +length(split_part(m.event_key,':',2))+3) ELSE m.event_key END mid,
 jsonb_build_object('owner',l.owner_id,'tenant',l.tenant_id,'page',l.page_id,
    'peer',l.psid,'seq',m.seq::text,'key',m.event_key,'digest',encode(m.fingerprint,'hex')) route
FROM veo_routing.messages m JOIN veo_routing.lanes l ON l.id=m.lane_id
JOIN public.pages p ON p.id=l.page_id AND p.veo_tenant_id=l.tenant_id AND p.veo_enabled;
REVOKE ALL ON veo_routing.report_messages FROM PUBLIC,anon,authenticated,service_role;

-- Keep the exact archive reader, receipt cutoff, cursor ordering, contact
-- filters and distinct-person count. Only routing metadata crosses this RPC.
DO $patch$
DECLARE def text; anchor text; extra text;
BEGIN
 def:=pg_get_functiondef('app_private.veo_report_history(uuid,timestamptz,timestamptz,timestamptz)'::regprocedure);
 anchor:='AND NOT EXISTS(SELECT FROM public.veo_event_inbox i WHERE i.event_key=identity_key.k)';
 IF strpos(def,anchor)=0 OR strpos(def,'veo_history_expand')=0 THEN RAISE EXCEPTION 'Archive reader changed'; END IF;
 extra:=$sql$
 UNION ALL
 SELECT m.event_key,m.occurred_at,jsonb_build_array(jsonb_build_object(
   's',CASE WHEN m.outbound THEN m.fb_page_id ELSE m.psid END,
   'r',CASE WHEN m.outbound THEN m.psid ELSE m.fb_page_id END,
   'route',m.route))
 FROM veo_routing.report_messages m
 WHERE m.page_id=pg AND m.received_at<=cutoff AND m.occurred_at BETWEEN lower_at AND upper_at
$sql$;
 EXECUTE replace(def,anchor,anchor||extra);

 -- Preserve source priority and the 24-message cap before requesting any body.
 def:=pg_get_functiondef('public.veo_demographic_sources_base(uuid,uuid)'::regprocedure);
 anchor:='unique_sources AS(SELECT DISTINCT ON(id) id,at,text,sender,basis FROM sources WHERE id IS NOT NULL AND text<>'''' ORDER BY id,priority,at DESC)';
 IF strpos(def,anchor)=0 OR strpos(def,'veo_history_expand')=0
    OR strpos(def,'LIMIT 24')=0 OR strpos(def,'claim_token=p_claim')=0
 THEN RAISE EXCEPTION 'Demographic reader changed'; END IF;
 extra:=$sql$merged_sources AS (
  SELECT s.id,s.at,s.text,s.sender,s.basis,s.priority,NULL::jsonb route
  FROM sources s WHERE s.id IS NOT NULL AND s.text<>''
  UNION ALL
  SELECT m.mid,m.occurred_at,NULL::text,'customer','launch_period_message',0,m.route
  FROM job j JOIN veo_routing.report_messages m ON m.page_id=j.page_id AND m.psid=j.psid
  WHERE m.evidence AND NOT m.outbound
 ), unique_sources AS(SELECT DISTINCT ON(id) id,at,text,sender,basis,route
    FROM merged_sources ORDER BY id,priority,at DESC,route IS NULL DESC)$sql$;
 def:=replace(def,anchor,extra);
 IF strpos(def,'jsonb_agg(to_jsonb(b) ORDER BY at,id)')=0 THEN RAISE EXCEPTION 'Unexpected demographic output'; END IF;
 EXECUTE replace(def,'jsonb_agg(to_jsonb(b) ORDER BY at,id)',
   'jsonb_agg(CASE WHEN b.route IS NULL THEN to_jsonb(b)-''route'' ELSE to_jsonb(b) END ORDER BY at,id)');

 def:=pg_get_functiondef('public.veo_collection_status(uuid)'::regprocedure);
 anchor:='FROM veo_event_inbox i WHERE i.page_id IN(SELECT id FROM accessible) GROUP BY i.page_id';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected collection status'; END IF;
 EXECUTE replace(def,anchor,$sql$FROM (
    SELECT page_id,received_at,status,last_error FROM public.veo_event_inbox WHERE page_id IN (SELECT id FROM accessible)
    UNION ALL
    SELECT l.page_id,t.reserved_at,t.state,CASE WHEN t.read_attempts>1 OR (t.state='ready' AND t.attempts>0) THEN 'retry' END
    FROM veo_routing.tickets t JOIN veo_routing.lanes l ON l.id=t.lane_id
    JOIN pages p ON p.id=l.page_id AND p.veo_tenant_id=l.tenant_id WHERE l.page_id IN (SELECT id FROM accessible)
    UNION ALL
    SELECT m.page_id,max(m.received_at),'done',NULL FROM veo_routing.report_messages m
    WHERE m.page_id IN (SELECT id FROM accessible)
    AND NOT EXISTS(SELECT FROM veo_routing.tickets t WHERE t.event_key=m.event_key)
    GROUP BY m.page_id
  ) i GROUP BY i.page_id$sql$);
END $patch$;

-- Add a due flag to the existing checkpoint without an extra request per minute.
CREATE FUNCTION public.veo_routing_work_due() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT FROM veo_routing.tickets t JOIN veo_routing.routes r USING(seq)
    WHERE t.state='pending' AND t.retry_read_at<=statement_timestamp())
 OR EXISTS(SELECT FROM veo_routing.tickets t JOIN veo_routing.routes r USING(seq)
    WHERE t.state IN ('ready','leased') AND t.due<=statement_timestamp()
      AND NOT EXISTS(SELECT FROM veo_routing.tickets earlier WHERE earlier.lane_id=t.lane_id AND earlier.seq<t.seq))
$$;
REVOKE ALL ON FUNCTION public.veo_routing_work_due() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_routing_work_due() TO service_role;
DO $patch$
DECLARE def text:=pg_get_functiondef('public.veo_record_scheduler_health(jsonb)'::regprocedure);
 anchor text:='snapshot:=public.veo_scheduler_health_snapshot();';
BEGIN
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected checkpoint'; END IF;
 EXECUTE replace(def,anchor,anchor||$sql$
   snapshot:=snapshot||jsonb_build_object('routed_due',public.veo_routing_work_due());$sql$);
END $patch$;

-- Only finished messages are available for exact owner lookups.
CREATE FUNCTION public.veo_routed_message(p_actor uuid,p_page uuid,p_key text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM public.veo_accounts a JOIN public.pages p ON p.veo_tenant_id=a.tenant_id
    WHERE a.user_id=p_actor AND a.active AND a.role='owner' AND p.id=p_page
      AND p.veo_enabled AND public.veo_can_page(p_actor,p_page))
 THEN RAISE EXCEPTION 'Owner access required' USING ERRCODE='42501'; END IF;
 RETURN (SELECT jsonb_build_object('route',m.route,'occurred_at',m.occurred_at,
    'received_at',m.received_at,'fb',m.fb_page_id) FROM veo_routing.report_messages m
    WHERE m.page_id=p_page AND m.event_key=p_key
    AND NOT EXISTS(SELECT FROM veo_routing.tickets t WHERE t.event_key=m.event_key));
END $$;
REVOKE ALL ON FUNCTION public.veo_routed_message(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_routed_message(uuid,uuid,text) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
