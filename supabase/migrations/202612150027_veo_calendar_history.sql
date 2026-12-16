BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='40s';

-- Placement of immutable historical events is independent of the writer for
-- a conversation. A compact calendar row already owns the exact message ID.
CREATE TABLE veo_routing.calendar_batches (
 number integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 batch uuid NOT NULL UNIQUE, owner_id uuid NOT NULL REFERENCES veo_routing.destinations(id),
 page_id uuid NOT NULL REFERENCES public.pages(id), tenant_id uuid NOT NULL REFERENCES public.veo_tenants(id),
 fb_page_id text NOT NULL CHECK(fb_page_id ~ '^[0-9]+$'),
 backup_hash text NOT NULL CHECK(backup_hash ~ '^[0-9a-f]{64}$'),
 rows_verified integer NOT NULL CHECK(rows_verified BETWEEN 1 AND 10000),
 published_at timestamptz NOT NULL DEFAULT now(), UNIQUE(number,page_id)
);
REVOKE ALL ON veo_routing.calendar_batches FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE app_private.veo_calendar_messages_compact
 ADD COLUMN history_number integer,
 ADD COLUMN history_received timestamptz,
 ADD COLUMN history_digest bytea,
 -- NULL on linked rows means the original payload was already empty.
 ADD COLUMN history_evidence boolean,
 ADD FOREIGN KEY(history_number,page_id) REFERENCES veo_routing.calendar_batches(number,page_id),
 ADD CONSTRAINT calendar_history_complete CHECK(
  (history_number IS NULL AND history_received IS NULL AND history_digest IS NULL AND history_evidence IS NULL)
  OR (history_number IS NOT NULL AND history_received IS NOT NULL AND history_digest IS NOT NULL
      AND octet_length(history_digest)=32 AND NOT manual_source AND get_byte(message_id,0)=1
      AND (history_evidence IS DISTINCT FROM true OR NOT outbound)));

CREATE FUNCTION veo_routing.protect_link() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF TG_TABLE_NAME='pages' THEN
    IF EXISTS(SELECT FROM veo_routing.calendar_batches WHERE page_id=OLD.id)
    THEN RAISE EXCEPTION 'Historical Page mapping is pinned'; END IF;
    RETURN NEW;
 END IF;
 RAISE EXCEPTION 'Historical event requires a verified replacement before removal';
END $$;
REVOKE ALL ON FUNCTION veo_routing.protect_link() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER pin_history_page BEFORE UPDATE OF fb_page_id,veo_tenant_id ON public.pages
 FOR EACH ROW WHEN (NEW.fb_page_id IS DISTINCT FROM OLD.fb_page_id OR NEW.veo_tenant_id IS DISTINCT FROM OLD.veo_tenant_id)
 EXECUTE FUNCTION veo_routing.protect_link();
CREATE TRIGGER pin_history_message BEFORE UPDATE OR DELETE ON app_private.veo_calendar_messages_compact
 FOR EACH ROW WHEN (OLD.history_number IS NOT NULL) EXECUTE FUNCTION veo_routing.protect_link();
CREATE TRIGGER pin_history_batch BEFORE UPDATE OR DELETE ON veo_routing.calendar_batches
 FOR EACH ROW EXECUTE FUNCTION veo_routing.protect_link();

CREATE VIEW veo_routing.calendar_records AS
 SELECT k.event_key,c.occurred_at,c.history_received received_at,c.outbound,c.history_evidence evidence,
 x.psid,c.page_id,b.fb_page_id,x.mid,c.message_id,b.number,
 jsonb_build_object('owner',b.owner_id,'tenant',b.tenant_id,'page',b.page_id,
    'peer',x.psid,'seq','history:'||k.event_key,'key',k.event_key,
    'digest',encode(c.history_digest,'hex'),'batch',b.batch) route
 FROM app_private.veo_calendar_messages_compact c
 JOIN veo_routing.calendar_batches b ON b.number=c.history_number AND b.page_id=c.page_id
 JOIN public.pages p ON p.id=b.page_id AND p.veo_tenant_id=b.tenant_id AND p.fb_page_id=b.fb_page_id AND p.veo_enabled
 CROSS JOIN LATERAL (SELECT app_private.veo_calendar_unpack_mid(c.message_id) mid,
    app_private.veo_calendar_unpack_psid(c.client_psid) psid) x
 CROSS JOIN LATERAL (SELECT b.fb_page_id||':messaging:'||x.mid event_key) k
 WHERE c.history_number IS NOT NULL;
REVOKE ALL ON veo_routing.calendar_records FROM PUBLIC,anon,authenticated,service_role;

-- Check the full canonical ID using the existing primary key. A lookup must
-- remain effective even if the Page is temporarily disabled.
CREATE FUNCTION veo_routing.calendar_replay(k text) RETURNS boolean
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT FROM public.pages p JOIN app_private.veo_calendar_messages_compact c ON c.page_id=p.id
 WHERE p.fb_page_id=split_part(k,':',1) AND c.message_id=app_private.veo_calendar_pack_mid(split_part(k,':',3))
 AND c.history_number IS NOT NULL AND p.fb_page_id||':messaging:'||app_private.veo_calendar_unpack_mid(c.message_id)=k)
$$;
REVOKE ALL ON FUNCTION veo_routing.calendar_replay(text) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE def text; anchor text;
BEGIN
 -- Preserve the indexed lane-only lookup for old keys and misses.
 EXECUTE 'CREATE VIEW veo_routing.lane_records AS '||pg_get_viewdef('veo_routing.cold_records'::regclass,true);
 REVOKE ALL ON veo_routing.lane_records FROM PUBLIC,anon,authenticated,service_role;
 def:=pg_get_functiondef('public.veo_shard_record(uuid,uuid,text)'::regprocedure);
 anchor:='    SELECT route INTO result FROM veo_routing.cold_records';
 IF strpos(def,anchor)=0 OR strpos(def,'Owner access required')=0 THEN RAISE EXCEPTION 'Unexpected reader'; END IF;
 EXECUTE replace(def,anchor,$sql$    SELECT route INTO result FROM veo_routing.calendar_records
    WHERE page_id=p_page AND message_id=app_private.veo_calendar_pack_mid(split_part(p_key,':',3)) AND event_key=p_key;
    IF FOUND THEN RETURN result; END IF;
$sql$||replace(anchor,'cold_records','lane_records'));

 def:=pg_get_functiondef('veo_routing.reserve(jsonb)'::regprocedure);
 anchor:='        IF EXISTS(SELECT FROM veo_routing.offloaded WHERE event_key=k)';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected reservation'; END IF;
 EXECUTE replace(replace(def,'veo_routing.cold_records','veo_routing.lane_records'),anchor,$sql$        IF veo_routing.calendar_replay(k) THEN
            IF split_part(k,':',1) IS DISTINCT FROM item->>'p_fb_page'
            THEN RAISE EXCEPTION 'Historical Page conflict'; END IF;
            CONTINUE;
        END IF;
$sql$||anchor);

 def:=pg_get_functiondef('veo_routing.guard_core()'::regprocedure);
 anchor:='IF EXISTS(SELECT FROM veo_routing.messages WHERE event_key=NEW.event_key)';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected guard'; END IF;
 EXECUTE replace(def,anchor,anchor||' OR veo_routing.calendar_replay(NEW.event_key)');

 def:=pg_get_functiondef('public.veo_ingest_event(text,text,timestamptz,jsonb)'::regprocedure);
 anchor:='OR EXISTS(SELECT FROM veo_routing.offloaded WHERE event_key=p_key)';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected ingestion'; END IF;
 EXECUTE replace(def,anchor,anchor||' OR veo_routing.calendar_replay(p_key)');

 -- Extend the existing history projection. Empty legacy envelopes never
 -- appeared in exports, and stay available only through the exact reader.
 def:=pg_get_viewdef('veo_routing.cold_records'::regclass,true);
 IF strpos(def,'offloaded')=0 THEN RAISE EXCEPTION 'Unexpected history view'; END IF;
 EXECUTE 'CREATE OR REPLACE VIEW veo_routing.cold_records AS '||rtrim(def,E'; \r\n')||$sql$
 UNION ALL SELECT event_key,occurred_at,received_at,outbound,evidence,psid,page_id,fb_page_id,mid,route
 FROM veo_routing.calendar_records WHERE evidence IS NOT NULL$sql$;

 def:=pg_get_functiondef('public.veo_head_calendar_batch(uuid,uuid,uuid,jsonb)'::regprocedure);
 anchor:='SELECT * FROM app_private.veo_calendar_messages_compact c';
 IF strpos(def,anchor)=0 OR strpos(def,'AND to_jsonb(c)=entry')=0 THEN RAISE EXCEPTION 'Unexpected calendar archiver'; END IF;
 def:=replace(def,anchor,'SELECT page_id,occurred_at,message_id,client_psid,outbound,manual_source FROM app_private.veo_calendar_messages_compact c');
 def:=replace(def,'AND NOT c.manual_source','AND NOT c.manual_source AND c.history_number IS NULL');
 EXECUTE replace(def,'AND to_jsonb(c)=entry',$sql$AND c.history_number IS NULL AND
    (to_jsonb(c)-ARRAY['history_number','history_received','history_digest','history_evidence'])=entry$sql$);
END $patch$;
NOTIFY pgrst,'reload schema';
COMMIT;
