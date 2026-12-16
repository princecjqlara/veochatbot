-- Private writer primitives. Live enrollment is separate from read placement.
BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='8s';
CREATE SCHEMA veo_routing;
REVOKE ALL ON SCHEMA veo_routing FROM PUBLIC;

CREATE TABLE veo_routing.destinations (
    id uuid PRIMARY KEY,
    accepting boolean NOT NULL DEFAULT false
);
-- Only a Page's explicit pool is eligible for first-time assignments.
CREATE TABLE veo_routing.pages (
    page_id uuid PRIMARY KEY REFERENCES public.pages(id),
    tenant_id uuid NOT NULL REFERENCES public.veo_tenants(id),
    route_writes boolean NOT NULL DEFAULT false,
    UNIQUE (page_id, tenant_id)
);
CREATE TABLE veo_routing.pool (
    page_id uuid NOT NULL REFERENCES veo_routing.pages(page_id),
    owner_id uuid NOT NULL REFERENCES veo_routing.destinations(id),
    PRIMARY KEY (page_id,owner_id)
);
CREATE TABLE veo_routing.lanes (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    page_id uuid NOT NULL, tenant_id uuid NOT NULL, psid text NOT NULL,
    owner_id uuid REFERENCES veo_routing.destinations(id), -- NULL pins legacy Core lanes
    FOREIGN KEY (page_id,tenant_id) REFERENCES veo_routing.pages(page_id,tenant_id),
    UNIQUE (page_id,psid)
);

-- The sequence and leases stay in Core so a delayed shard write cannot let a
-- newer reply overtake an earlier event. No message body is stored here.
CREATE TABLE veo_routing.tickets (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    lane_id bigint NOT NULL REFERENCES veo_routing.lanes(id),
    event_key text NOT NULL UNIQUE,
    fingerprint bytea NOT NULL,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','leased')),
    attempts integer NOT NULL DEFAULT 0,
    due timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ticket_heads ON veo_routing.tickets(lane_id,seq);
CREATE INDEX ticket_due ON veo_routing.tickets(due,seq) WHERE state IN ('ready','leased');
-- Completed work retains just the existing reversible key format and a lane
-- reference. The fingerprint, lease and retry indexes cover in-flight work only.
CREATE TABLE veo_routing.completed (
    event_key bytea PRIMARY KEY,
    lane_id bigint NOT NULL REFERENCES veo_routing.lanes(id)
);

-- Only single-event envelopes from the verified webhook normalizer are accepted.
CREATE FUNCTION veo_routing.peer(body jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE e jsonb:=body#>'{entry,0}'; m jsonb; sender text; recipient text; peer text;
BEGIN
    IF body->>'object' IS DISTINCT FROM 'page' OR jsonb_array_length(body->'entry') IS DISTINCT FROM 1
       OR num_nonnulls(e->'messaging',e->'standby',e->'changes')<>1
       OR jsonb_array_length(coalesce(e->'messaging',e->'standby',e->'changes')) IS DISTINCT FROM 1
    THEN RAISE EXCEPTION 'Invalid normalized event'; END IF;
    IF e ? 'changes' THEN RETURN NULL; END IF;
    m:=coalesce(e#>'{messaging,0}',e#>'{standby,0}');
    sender:=m#>>'{sender,id}'; recipient:=m#>>'{recipient,id}';
    IF sender=e->>'id' THEN peer:=recipient;
    ELSIF recipient=e->>'id' THEN peer:=sender;
    ELSE RAISE EXCEPTION 'Message outside Page scope'; END IF;
    IF peer IS NULL OR peer !~ '^[0-9]{1,40}$' OR peer=e->>'id'
    THEN RAISE EXCEPTION 'Ambiguous conversation'; END IF;
    RETURN peer;
END $$;

-- Prevent a legacy writer or rollback from creating a second inbox for a
-- routed conversation. Also pin legacy lanes until an explicit migration.
CREATE FUNCTION veo_routing.guard_core() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE peer_id text;
BEGIN
    IF EXISTS (SELECT FROM veo_routing.pages WHERE page_id=NEW.page_id AND route_writes) THEN
        peer_id:=veo_routing.peer(NEW.payload);
        IF peer_id IS NOT NULL AND NOT EXISTS (
            SELECT FROM veo_routing.lanes WHERE page_id=NEW.page_id AND psid=peer_id AND owner_id IS NULL
        ) THEN RAISE EXCEPTION 'Conversation requires routing'; END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER require_route BEFORE INSERT ON public.veo_event_inbox
FOR EACH ROW EXECUTE FUNCTION veo_routing.guard_core();

CREATE FUNCTION veo_routing.reserve(batch jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE item jsonb; k text; pg uuid; tenant uuid; destination uuid; peer_id text;
    registered uuid; lane veo_routing.lanes; ticket veo_routing.tickets; result jsonb:='[]'; moment timestamptz;
BEGIN
    IF jsonb_typeof(batch) IS DISTINCT FROM 'array' OR jsonb_array_length(batch)>50
    THEN RAISE EXCEPTION 'Invalid routing batch'; END IF;
    FOR k IN SELECT DISTINCT value->>'p_key' FROM jsonb_array_elements(batch) ORDER BY 1 LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('veo-event-identity:'||k,0));
    END LOOP;
    FOR item IN SELECT value FROM jsonb_array_elements(batch) LOOP
        k:=item->>'p_key'; moment:=(item->>'p_at')::timestamptz;
        IF nullif(k,'') IS NULL OR moment IS NULL OR item->>'p_fb_page' IS DISTINCT FROM item#>>'{p_payload,entry,0,id}'
        THEN RAISE EXCEPTION 'Invalid Page event'; END IF;
        SELECT p.id,p.veo_tenant_id INTO pg,tenant FROM public.pages p
        JOIN public.veo_tenants t ON t.id=p.veo_tenant_id
        WHERE p.fb_page_id=item->>'p_fb_page' AND p.veo_enabled AND t.launch_at<=moment FOR SHARE OF p,t;
        IF NOT FOUND THEN CONTINUE; END IF;
        IF EXISTS (SELECT FROM public.veo_event_inbox WHERE event_key=k AND page_id=pg)
           OR EXISTS (SELECT FROM app_private.veo_event_archive_keys ak
              JOIN app_private.veo_event_archives a USING(archive_number)
              WHERE ak.event_key=app_private.veo_archive_key(k) AND a.page_id=pg AND a.state='committed')
        THEN CONTINUE; END IF;

        SELECT tenant_id INTO registered FROM veo_routing.pages WHERE page_id=pg AND route_writes FOR SHARE;
        IF registered IS NOT NULL AND registered<>tenant THEN RAISE EXCEPTION 'Page tenant changed'; END IF;
        peer_id:=CASE WHEN registered IS NOT NULL THEN veo_routing.peer(item->'p_payload') END;
        IF peer_id IS NULL THEN
            PERFORM public.veo_ingest_event(item->>'p_fb_page',k,moment,item->'p_payload');
            CONTINUE;
        END IF;

        SELECT * INTO lane FROM veo_routing.lanes WHERE page_id=pg AND psid=peer_id FOR UPDATE;
        IF NOT FOUND THEN
            IF EXISTS (SELECT FROM public.contacts WHERE page_id=pg AND psid=peer_id)
              OR EXISTS (SELECT FROM public.veo_event_inbox WHERE status<>'done'
                        AND conversation_key=pg::text||':'||peer_id)
            THEN destination:=NULL;
            ELSE
                -- Rendezvous hashing is used only on first contact. Once saved,
                -- the lane wins even after removal from the allocation pool.
                SELECT d.id INTO destination FROM veo_routing.pool s
                JOIN veo_routing.destinations d ON d.id=s.owner_id
                WHERE s.page_id=pg AND d.accepting
                ORDER BY sha256(convert_to(tenant::text||':'||pg::text||':'||peer_id||':'||d.id::text,'UTF8')) DESC,d.id
                LIMIT 1 FOR SHARE OF s,d;
                IF NOT FOUND THEN RAISE EXCEPTION 'Closed to new conversations'; END IF;
            END IF;
            INSERT INTO veo_routing.lanes(page_id,tenant_id,psid,owner_id)
            VALUES(pg,tenant,peer_id,destination) ON CONFLICT(page_id,psid) DO NOTHING;
            SELECT * INTO STRICT lane FROM veo_routing.lanes WHERE page_id=pg AND psid=peer_id FOR UPDATE;
        END IF;
        IF EXISTS (SELECT FROM veo_routing.completed WHERE event_key=app_private.veo_archive_key(k)) THEN
            IF NOT EXISTS (SELECT FROM veo_routing.completed WHERE event_key=app_private.veo_archive_key(k)
                           AND lane_id=lane.id) THEN RAISE EXCEPTION 'Completed event identity conflict'; END IF;
            CONTINUE;
        END IF;
        SELECT * INTO ticket FROM veo_routing.tickets WHERE event_key=k;
        IF FOUND AND ticket.lane_id<>lane.id THEN RAISE EXCEPTION 'Event identity conflict'; END IF;
        IF lane.owner_id IS NULL THEN
            PERFORM public.veo_ingest_event(item->>'p_fb_page',k,moment,item->'p_payload');
            CONTINUE;
        END IF;
        IF ticket.seq IS NULL THEN
            INSERT INTO veo_routing.tickets(lane_id,event_key,fingerprint)
            VALUES(lane.id,k,sha256(convert_to(item::text,'UTF8'))) RETURNING * INTO ticket;
        END IF;
        IF ticket.state<>'pending' THEN CONTINUE; END IF;
        result:=result||jsonb_build_object('owner',lane.owner_id,'tenant',tenant,'page',pg,
            'peer',peer_id,'seq',ticket.seq::text,'key',k,'digest',encode(ticket.fingerprint,'hex'));
    END LOOP;
    RETURN result;
END $$;

-- A verified shard readback is required before queue visibility or contact effects.
CREATE FUNCTION veo_routing.publish(receipts jsonb) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE r jsonb; item jsonb; current_ticket veo_routing.tickets; pg uuid; n integer:=0;
BEGIN
    FOR r IN SELECT value FROM jsonb_array_elements(receipts) ORDER BY (value->>'seq')::bigint LOOP
        item:=r->'event'; pg:=(r->>'page')::uuid;
        SELECT t.* INTO STRICT current_ticket FROM veo_routing.tickets t
        JOIN veo_routing.lanes l ON l.id=t.lane_id JOIN public.pages p ON p.id=l.page_id
        JOIN public.veo_tenants v ON v.id=p.veo_tenant_id
        WHERE t.seq=(r->>'seq')::bigint AND t.event_key=item->>'p_key'
          AND t.fingerprint=sha256(convert_to(item::text,'UTF8'))
          AND l.owner_id=(r->>'owner')::uuid AND l.tenant_id=(r->>'tenant')::uuid
          AND l.page_id=pg AND l.psid=veo_routing.peer(item->'p_payload')
          AND p.veo_enabled AND p.veo_tenant_id=l.tenant_id AND p.fb_page_id=item->>'p_fb_page'
          AND v.launch_at<=(item->>'p_at')::timestamptz FOR UPDATE OF t;
        IF current_ticket.state='pending' THEN
            PERFORM public.veo_capture_inbound_contact(pg,(item->>'p_at')::timestamptz,item->'p_payload');
            PERFORM public.veo_calendar_capture_message(pg,(item->>'p_at')::timestamptz,item->'p_payload');
            UPDATE veo_routing.tickets SET state='ready' WHERE seq=current_ticket.seq;
        END IF;
        n:=n+1;
    END LOOP;
    RETURN n;
END $$;
CREATE VIEW veo_routing.routes AS
SELECT t.seq, t.state, t.due, l.owner_id, p.fb_page_id,
       jsonb_build_object('owner',l.owner_id,'tenant',l.tenant_id,'page',l.page_id,
            'peer',l.psid,'seq',t.seq::text,'key',t.event_key,'digest',encode(t.fingerprint,'hex')) AS route
FROM veo_routing.tickets t JOIN veo_routing.lanes l ON l.id=t.lane_id
JOIN public.pages p ON p.id=l.page_id AND p.veo_tenant_id=l.tenant_id AND p.veo_enabled
JOIN public.veo_tenants v ON v.id=p.veo_tenant_id AND v.launch_at IS NOT NULL;

CREATE FUNCTION veo_routing.claim(destination uuid, batch_size integer) RETURNS jsonb
LANGUAGE sql SET search_path=pg_catalog AS $$
    WITH heads AS (
        SELECT t.seq,r.route FROM veo_routing.tickets t JOIN veo_routing.routes r USING(seq)
        WHERE r.owner_id=destination AND t.state IN ('ready','leased') AND t.due<=now()
          AND NOT EXISTS (SELECT FROM veo_routing.tickets earlier WHERE earlier.lane_id=t.lane_id
                          AND earlier.seq<t.seq)
        ORDER BY t.seq LIMIT greatest(1,least(batch_size,20)) FOR UPDATE OF t SKIP LOCKED
    ), leased AS (
        UPDATE veo_routing.tickets t SET state='leased',due=now()+interval '5 minutes',attempts=attempts+1
        FROM heads WHERE t.seq=heads.seq
        RETURNING heads.route||jsonb_build_object('attempt',t.attempts) AS route
    ) SELECT coalesce(jsonb_agg(route),'[]') FROM leased
$$;

CREATE FUNCTION veo_routing.finish(ticket bigint, attempt integer, succeeded boolean) RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE k text;
BEGIN
    IF succeeded THEN
        SELECT event_key INTO k FROM veo_routing.tickets WHERE seq=ticket;
        IF NOT FOUND THEN RETURN false; END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended('veo-event-identity:'||k,0));
        WITH retired AS (
            DELETE FROM veo_routing.tickets
            WHERE seq=ticket AND state='leased' AND attempts=attempt AND due>now()
            RETURNING event_key,lane_id
        ) INSERT INTO veo_routing.completed(event_key,lane_id)
          SELECT app_private.veo_archive_key(event_key),lane_id FROM retired;
    ELSE
        UPDATE veo_routing.tickets SET state='ready',
            due=now()+interval '30 seconds'*least(720,power(2,least(attempts,10)))
        WHERE seq=ticket AND state='leased' AND attempts=attempt AND due>now();
    END IF;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA veo_routing FROM PUBLIC;
REVOKE ALL ON SCHEMA veo_routing FROM anon,authenticated,service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA veo_routing FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
