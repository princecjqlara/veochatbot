BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='10s';
-- Snapshot the routing rules, including only exceptions to bucket placement.
-- Original batch owner and recovery receipts remain permanently pinned.
LOCK TABLE veo_routing.buckets,veo_routing.lanes,veo_routing.calendar_batches IN SHARE MODE;
CREATE TABLE veo_routing.history_window(
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    last_number integer NOT NULL CHECK(last_number>=0)
);
CREATE TABLE veo_routing.history_slots(
    slot smallint PRIMARY KEY CHECK(slot BETWEEN 0 AND 1023),
    owner_id uuid NOT NULL REFERENCES veo_routing.destinations(id)
);
CREATE TABLE veo_routing.history_exceptions(
    tenant_id uuid NOT NULL,page_id uuid NOT NULL,psid text NOT NULL,
    owner_id uuid NOT NULL REFERENCES veo_routing.destinations(id),
    PRIMARY KEY(tenant_id,page_id,psid)
);
CREATE TABLE veo_routing.history_placement(
    number integer PRIMARY KEY REFERENCES veo_routing.calendar_batches(number),
    second_count integer NOT NULL CHECK(second_count BETWEEN 0 AND 10000),
    third_count integer NOT NULL CHECK(third_count BETWEEN 0 AND 10000),
    published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK(second_count+third_count BETWEEN 1 AND 10000)
);
REVOKE ALL ON veo_routing.history_window,veo_routing.history_slots,veo_routing.history_exceptions,
    veo_routing.history_placement FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO veo_routing.history_window(last_number)
    SELECT coalesce(max(number),0) FROM veo_routing.calendar_batches;
INSERT INTO veo_routing.history_slots SELECT slot,owner_id FROM veo_routing.buckets WHERE owner_id IS NOT NULL;
INSERT INTO veo_routing.history_exceptions
    SELECT l.tenant_id,l.page_id,l.psid,l.owner_id FROM veo_routing.lanes l
    JOIN veo_routing.history_slots s ON s.slot=veo_routing.slot(l.tenant_id,l.page_id,l.psid)
    WHERE l.owner_id IS NOT NULL AND l.owner_id<>s.owner_id;
CREATE TRIGGER frozen_history_window BEFORE INSERT OR UPDATE OR DELETE ON veo_routing.history_window
    FOR EACH ROW EXECUTE FUNCTION veo_routing.protect_link();
CREATE TRIGGER frozen_history_slots BEFORE INSERT OR UPDATE OR DELETE ON veo_routing.history_slots
    FOR EACH ROW EXECUTE FUNCTION veo_routing.protect_link();
CREATE TRIGGER frozen_history_exceptions BEFORE INSERT OR UPDATE OR DELETE ON veo_routing.history_exceptions
    FOR EACH ROW EXECUTE FUNCTION veo_routing.protect_link();
CREATE TRIGGER pinned_history_placement BEFORE UPDATE OR DELETE ON veo_routing.history_placement
    FOR EACH ROW EXECUTE FUNCTION veo_routing.protect_link();
CREATE FUNCTION veo_routing.history_contact_owner(tenant uuid,pg uuid,peer text)
RETURNS uuid LANGUAGE sql STABLE STRICT SET search_path=pg_catalog AS $$
    SELECT coalesce(
        (SELECT owner_id FROM veo_routing.history_exceptions WHERE tenant_id=tenant AND page_id=pg AND psid=peer),
        (SELECT owner_id FROM veo_routing.history_slots WHERE slot=veo_routing.slot(tenant,pg,peer)))
$$;
CREATE FUNCTION veo_routing.check_history_placement() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS(SELECT FROM veo_routing.calendar_batches b CROSS JOIN veo_routing.history_window w
        WHERE b.number=NEW.number AND b.number<=w.last_number
          AND b.rows_verified=NEW.second_count+NEW.third_count)
        OR (SELECT count(*) FROM veo_routing.history_slots WHERE owner_id IN
            ('b84e87ab-c189-4137-b315-27a3a8261e71','344244fa-fc9d-4d63-8811-bee86d593d57'))<>1024
    THEN RAISE EXCEPTION 'Incomplete history placement'; END IF;
    NEW.published_at:=clock_timestamp();
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION veo_routing.history_contact_owner(uuid,uuid,text),veo_routing.check_history_placement()
    FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER check_history_placement BEFORE INSERT ON veo_routing.history_placement
    FOR EACH ROW EXECUTE FUNCTION veo_routing.check_history_placement();

-- The view is the common route source for exact reads, reports and exports.
-- Preserve the original disabled-Page, tenant and message identity predicates.
CREATE OR REPLACE VIEW veo_routing.calendar_records AS
 SELECT k.event_key,c.occurred_at,c.history_received received_at,c.outbound,c.history_evidence evidence,
 x.psid,c.page_id,b.fb_page_id,x.mid,c.message_id,b.number,
 jsonb_build_object('owner',CASE WHEN h.number IS NULL THEN b.owner_id
    ELSE veo_routing.history_contact_owner(b.tenant_id,b.page_id,x.psid) END,
    'tenant',b.tenant_id,'page',b.page_id,
    'peer',x.psid,'seq','history:'||k.event_key,'key',k.event_key,
    'digest',encode(c.history_digest,'hex'),'batch',b.batch) route
 FROM app_private.veo_calendar_messages_compact c
 JOIN veo_routing.calendar_batches b ON b.number=c.history_number AND b.page_id=c.page_id
 JOIN public.pages p ON p.id=b.page_id AND p.veo_tenant_id=b.tenant_id AND p.fb_page_id=b.fb_page_id AND p.veo_enabled
 LEFT JOIN veo_routing.history_placement h ON h.number=b.number
 CROSS JOIN LATERAL (SELECT app_private.veo_calendar_unpack_mid(c.message_id) mid,
    app_private.veo_calendar_unpack_psid(c.client_psid) psid) x
 CROSS JOIN LATERAL (SELECT b.fb_page_id||':messaging:'||x.mid event_key) k
 WHERE c.history_number IS NOT NULL;
REVOKE ALL ON veo_routing.calendar_records FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
