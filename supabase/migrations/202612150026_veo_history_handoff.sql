BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='15s';

-- Only the encrypted owner has the original body. The historical assignment
-- and exact digest stay in Core for replay prevention and verified reads.
CREATE TABLE veo_routing.offloaded (
 event_key text PRIMARY KEY, lane_id bigint NOT NULL REFERENCES veo_routing.history(lane_id),
 fingerprint bytea NOT NULL CHECK(octet_length(fingerprint)=32),
 occurred_at timestamptz NOT NULL, received_at timestamptz NOT NULL,
 outbound boolean, -- NULL for non-message events
 evidence boolean NOT NULL
);
CREATE INDEX offloaded_lane ON veo_routing.offloaded(lane_id,occurred_at DESC);
REVOKE ALL ON veo_routing.offloaded FROM PUBLIC,anon,authenticated,service_role;

CREATE VIEW veo_routing.cold_records AS
SELECT m.event_key,m.occurred_at,m.received_at,m.outbound,m.evidence,l.psid,l.page_id,p.fb_page_id,
 substring(m.event_key FROM length(split_part(m.event_key,':',1))
   +length(split_part(m.event_key,':',2))+3) mid,
 jsonb_build_object('owner',l.owner_id,'tenant',l.tenant_id,'page',l.page_id,
    'peer',l.psid,'seq','history:'||m.event_key,'key',m.event_key,
    'digest',encode(m.fingerprint,'hex'),'batch',h.batch) route
FROM veo_routing.offloaded m JOIN veo_routing.history h USING(lane_id)
JOIN veo_routing.lanes l ON l.id=m.lane_id
JOIN public.pages p ON p.id=l.page_id AND p.veo_tenant_id=l.tenant_id AND p.veo_enabled;
REVOKE ALL ON veo_routing.cold_records FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the published reader signature and access check. The existing
-- branch remains available for a copied conversation before final handoff.
DO $patch$
DECLARE def text; anchor text;
BEGIN
 def:=pg_get_functiondef('public.veo_shard_record(uuid,uuid,text)'::regprocedure);
 anchor:='    SELECT jsonb_build_object(''owner'',l.owner_id';
 IF strpos(def,anchor)=0 OR strpos(def,'Owner access required')=0 THEN RAISE EXCEPTION 'Unexpected owner reader'; END IF;
 EXECUTE replace(def,anchor,$sql$    SELECT route INTO result FROM veo_routing.cold_records
    WHERE page_id=p_page AND event_key=p_key;
    IF FOUND THEN RETURN result; END IF;
$sql$||anchor);

 def:=pg_get_functiondef('veo_routing.reserve(jsonb)'::regprocedure);
 anchor:='        IF EXISTS(SELECT FROM veo_routing.messages WHERE event_key=k)';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected reservation'; END IF;
 EXECUTE replace(def,anchor,$sql$        IF EXISTS(SELECT FROM veo_routing.offloaded WHERE event_key=k) THEN
            IF NOT EXISTS(SELECT FROM veo_routing.cold_records c WHERE c.event_key=k AND c.page_id=pg
                AND c.psid=veo_routing.peer(item->'p_payload')) THEN RAISE EXCEPTION 'History identity conflict'; END IF;
            CONTINUE;
        END IF;
$sql$||anchor);

 def:=pg_get_functiondef('veo_routing.guard_core()'::regprocedure);
 anchor:='IF EXISTS(SELECT FROM veo_routing.messages WHERE event_key=NEW.event_key)';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected replay guard'; END IF;
 EXECUTE replace(def,anchor,anchor||' OR EXISTS(SELECT FROM veo_routing.offloaded WHERE event_key=NEW.event_key)');

 def:=pg_get_functiondef('public.veo_ingest_event(text,text,timestamptz,jsonb)'::regprocedure);
 anchor:='IF EXISTS(SELECT 1 FROM veo_event_inbox i WHERE i.event_key=p_key AND i.page_id=pg)';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected legacy ingestion'; END IF;
 EXECUTE replace(def,anchor,anchor||' OR EXISTS(SELECT FROM veo_routing.offloaded WHERE event_key=p_key)');

 def:=pg_get_functiondef('app_private.veo_report_history(uuid,timestamptz,timestamptz,timestamptz)'::regprocedure);
 anchor:='WHERE m.page_id=pg AND m.received_at<=cutoff AND m.occurred_at BETWEEN lower_at AND upper_at';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected export'; END IF;
 EXECUTE replace(def,anchor,anchor||$sql$
 UNION ALL
 SELECT m.event_key,m.occurred_at,CASE WHEN m.outbound IS NULL THEN '[]'::jsonb
 ELSE jsonb_build_array(jsonb_build_object(
   's',CASE WHEN m.outbound THEN m.fb_page_id ELSE m.psid END,
   'r',CASE WHEN m.outbound THEN m.psid ELSE m.fb_page_id END,
   'route',m.route)) END FROM veo_routing.cold_records m
 WHERE m.page_id=pg AND m.received_at<=cutoff AND m.occurred_at BETWEEN lower_at AND upper_at
$sql$);

 def:=pg_get_functiondef('public.veo_demographic_sources_base(uuid,uuid)'::regprocedure);
 anchor:='WHERE m.evidence AND NOT m.outbound';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected demographic source'; END IF;
 EXECUTE replace(def,anchor,anchor||$sql$
  UNION ALL
  SELECT m.mid,m.occurred_at,NULL::text,'customer','launch_period_message',0,m.route
  FROM job j JOIN veo_routing.cold_records m ON m.page_id=j.page_id AND m.psid=j.psid
  WHERE m.evidence AND NOT m.outbound$sql$);

 def:=pg_get_functiondef('public.veo_collection_status(uuid)'::regprocedure);
 anchor:='FROM public.veo_event_inbox WHERE page_id IN (SELECT id FROM accessible)';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected collection status'; END IF;
 EXECUTE replace(def,anchor,anchor||$sql$
    UNION ALL SELECT page_id,max(received_at),'done',NULL FROM veo_routing.cold_records
      WHERE page_id IN (SELECT id FROM accessible) GROUP BY page_id$sql$);

 def:=pg_get_functiondef('public.veo_dashboard(uuid,date)'::regprocedure);
 anchor:='(SELECT max(occurred_at) FROM veo_event_inbox WHERE page_id=p.id)';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected dashboard'; END IF;
 EXECUTE replace(def,anchor,anchor||',(SELECT max(occurred_at) FROM veo_routing.cold_records WHERE page_id=p.id),
 (SELECT max(occurred_at) FROM veo_routing.report_messages WHERE page_id=p.id)');
END $patch$;
NOTIFY pgrst,'reload schema';
COMMIT;
