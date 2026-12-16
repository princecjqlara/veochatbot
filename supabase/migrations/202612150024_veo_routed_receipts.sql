BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='10s';
-- Install before opening the first Page. No backfill of unknown ownership.
DO $$
BEGIN
 IF EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
 OR EXISTS(SELECT FROM veo_routing.tickets) OR EXISTS(SELECT FROM veo_routing.completed)
 THEN RAISE EXCEPTION 'Expected a closed, empty routed queue'; END IF;
END $$;

-- The message index also guards replay. Non-message events retain only
-- their existing exact encoded key after the processing lease completes.
CREATE TABLE veo_routing.messages(
 event_key text PRIMARY KEY, lane_id bigint NOT NULL REFERENCES veo_routing.lanes(id),
 seq bigint NOT NULL, fingerprint bytea NOT NULL CHECK(octet_length(fingerprint)=32),
 occurred_at timestamptz NOT NULL, received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 outbound boolean NOT NULL, has_mid boolean NOT NULL, evidence boolean NOT NULL
);
CREATE INDEX message_lane_time ON veo_routing.messages(lane_id,occurred_at DESC);
REVOKE ALL ON veo_routing.messages FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE veo_routing.tickets ADD COLUMN reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 ADD COLUMN retry_read_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '30 seconds',
 ADD COLUMN read_attempts integer NOT NULL DEFAULT 0;
CREATE INDEX recovery_due ON veo_routing.tickets(retry_read_at,seq) WHERE state='pending';

CREATE FUNCTION veo_routing.record_message(t veo_routing.tickets,item jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE e jsonb:=item#>'{p_payload,entry,0}'; m jsonb; mid text; is_out boolean;
BEGIN
 m:=coalesce(e#>'{messaging,0}',e#>'{standby,0}');
 IF jsonb_typeof(m->'message') IS DISTINCT FROM 'object' THEN RETURN; END IF;
 mid:=nullif(m#>>'{message,mid}','');
 is_out:=m#>>'{sender,id}'=e->>'id';
 IF mid IS NOT NULL AND t.event_key IS DISTINCT FROM ((e->>'id')||
     CASE WHEN e ? 'messaging' THEN ':messaging:' ELSE ':standby:' END||mid)
 THEN RAISE EXCEPTION 'Message identity mismatch'; END IF;
 INSERT INTO veo_routing.messages(event_key,lane_id,seq,fingerprint,occurred_at,outbound,has_mid,evidence)
 VALUES(t.event_key,t.lane_id,t.seq,t.fingerprint,(item->>'p_at')::timestamptz,is_out,mid IS NOT NULL,
   NOT is_out AND coalesce(m#>>'{message,is_echo}','false')<>'true'
   AND coalesce(m#>>'{message,is_deleted}','false')<>'true' AND nullif(m#>>'{message,text}','') IS NOT NULL);
END $$;
REVOKE ALL ON FUNCTION veo_routing.record_message(veo_routing.tickets,jsonb) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE def text; needle text;
BEGIN
 def:=pg_get_functiondef('veo_routing.reserve(jsonb)'::regprocedure);
 needle:='        SELECT tenant_id INTO registered';
 IF strpos(def,needle)=0 OR strpos(def,'veo_routing.slot(tenant,pg,peer_id)')=0
 THEN RAISE EXCEPTION 'Unexpected reservation protocol'; END IF;
 EXECUTE replace(def,needle,$insert$        IF EXISTS(SELECT FROM veo_routing.messages WHERE event_key=k) THEN
            IF NOT EXISTS(SELECT FROM veo_routing.messages m JOIN veo_routing.lanes l ON l.id=m.lane_id
              WHERE m.event_key=k AND l.page_id=pg AND l.tenant_id=tenant
              AND l.psid=veo_routing.peer(item->'p_payload'))
            THEN RAISE EXCEPTION 'Routed identity conflict'; END IF;
            CONTINUE;
        END IF;
$insert$||needle);
 def:=pg_get_functiondef('veo_routing.publish(jsonb)'::regprocedure);
 needle:='            PERFORM public.veo_capture_inbound_contact';
 IF strpos(def,needle)=0 OR strpos(def,'t.fingerprint=sha256')=0 THEN RAISE EXCEPTION 'Unexpected publication protocol'; END IF;
 EXECUTE replace(def,needle,$insert$            PERFORM veo_routing.record_message(current_ticket,item);
$insert$||needle);
 def:=pg_get_functiondef('veo_routing.guard_core()'::regprocedure);
 needle:='    IF EXISTS (SELECT FROM veo_routing.pages';
 IF strpos(def,needle)=0 THEN RAISE EXCEPTION 'Unexpected Core guard'; END IF;
 EXECUTE replace(def,needle,$insert$    IF EXISTS(SELECT FROM veo_routing.messages WHERE event_key=NEW.event_key)
       OR EXISTS(SELECT FROM veo_routing.completed WHERE event_key=app_private.veo_archive_key(NEW.event_key))
       OR EXISTS(SELECT FROM veo_routing.tickets WHERE event_key=NEW.event_key)
    THEN RETURN NULL; END IF;
$insert$||needle);
END $patch$;

CREATE OR REPLACE FUNCTION veo_routing.finish(ticket bigint,attempt integer,succeeded boolean) RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE k text; retired veo_routing.tickets; customer uuid;
BEGIN
 IF NOT succeeded THEN
    UPDATE veo_routing.tickets SET state='ready',
        due=now()+interval '30 seconds'*least(720,power(2,least(attempts,10)))
    WHERE seq=ticket AND state='leased' AND attempts=attempt AND due>clock_timestamp();
    RETURN FOUND;
 END IF;
 SELECT event_key INTO k FROM veo_routing.tickets WHERE seq=ticket;
 IF NOT FOUND OR succeeded IS NULL THEN RETURN false; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('veo-event-identity:'||k,0));
 DELETE FROM veo_routing.tickets WHERE seq=ticket AND state='leased' AND attempts=attempt
     AND due>clock_timestamp() RETURNING * INTO retired;
 IF NOT FOUND THEN RETURN false; END IF;
 IF EXISTS(SELECT FROM veo_routing.messages m WHERE m.event_key=k AND m.lane_id=retired.lane_id
           AND m.seq=retired.seq AND m.fingerprint=retired.fingerprint) THEN
    SELECT c.id INTO customer FROM veo_routing.messages m
    JOIN veo_routing.lanes l ON l.id=m.lane_id
    JOIN public.pages p ON p.id=l.page_id AND p.veo_tenant_id=l.tenant_id AND p.veo_enabled
    JOIN public.contacts c ON c.page_id=p.id AND c.psid=l.psid
    WHERE m.event_key=k AND m.evidence;
    IF customer IS NOT NULL THEN PERFORM public.veo_demographic_enqueue(customer); END IF;
 ELSE
    INSERT INTO veo_routing.completed(event_key,lane_id) VALUES(app_private.veo_archive_key(k),retired.lane_id);
 END IF;
 RETURN true;
END $$;

-- Small time-bounded recovery leases prevent a missing object at the front
-- of the queue from monopolising every run. No retry changes the owner.
CREATE FUNCTION public.veo_recoverable_routes(p_owner uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='500ms' AS $$
 WITH candidates AS (
    SELECT t.seq,r.route FROM veo_routing.tickets t JOIN veo_routing.routes r USING(seq)
    WHERE t.state='pending' AND r.owner_id=p_owner AND t.retry_read_at<=now()
    ORDER BY t.retry_read_at,t.seq LIMIT 5 FOR UPDATE OF t SKIP LOCKED
 ), claimed AS (
    UPDATE veo_routing.tickets t SET read_attempts=t.read_attempts+1,
        retry_read_at=now()+interval '1 minute'*least(60,power(2,least(t.read_attempts,6)))
    FROM candidates c WHERE t.seq=c.seq RETURNING c.route
 ) SELECT coalesce(jsonb_agg(route),'[]') FROM claimed
$$;
REVOKE ALL ON FUNCTION public.veo_recoverable_routes(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_recoverable_routes(uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
