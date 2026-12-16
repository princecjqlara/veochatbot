BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='8s';
-- Only the new-lane selector changes. Existing Core lanes, application
-- transacting through legacy ingestion and the write activation gate stay put.
DO $patch$
DECLARE
    def text:=pg_get_functiondef('veo_routing.reserve(jsonb)'::regprocedure);
    old text:=$old$                -- Rendezvous hashing is used only on first contact. Once saved,
                -- the lane wins even after removal from the allocation pool.
                SELECT d.id INTO destination FROM veo_routing.pool s
                JOIN veo_routing.destinations d ON d.id=s.owner_id
                WHERE s.page_id=pg AND d.accepting
                ORDER BY sha256(convert_to(tenant::text||':'||pg::text||':'||peer_id||':'||d.id::text,'UTF8')) DESC,d.id
                LIMIT 1 FOR SHARE OF s,d;
                IF NOT FOUND THEN RAISE EXCEPTION 'Closed to new conversations'; END IF;$old$;
    replacement text:=$new$                SELECT b.owner_id INTO STRICT destination FROM veo_routing.buckets b
                WHERE b.slot=veo_routing.slot(tenant,pg,peer_id) FOR SHARE;
                IF destination IS NOT NULL AND NOT EXISTS (
                    SELECT FROM veo_routing.pool s JOIN veo_routing.destinations d ON d.id=s.owner_id
                    WHERE s.page_id=pg AND d.id=destination AND d.accepting FOR SHARE OF s,d
                ) THEN RAISE EXCEPTION 'Assigned destination not accepting new conversations'; END IF;$new$;
BEGIN
    IF strpos(def,old)=0 OR strpos(def,'AND route_writes FOR SHARE')=0
       OR EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
       OR (SELECT count(*) FROM veo_routing.buckets)<>1024
    THEN RAISE EXCEPTION 'Unexpected conversation writer state'; END IF;
    EXECUTE replace(def,old,replacement);
END $patch$;
-- Operator-only rebalance. A stale generation can never move a bucket twice.
-- A move applies only to unpinned profiles. Live writer handoff is separate.
CREATE FUNCTION veo_routing.assign_bucket(p_slot integer,p_generation bigint,p_owner uuid)
RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE next_generation bigint;
BEGIN
    LOCK TABLE veo_routing.pages IN SHARE MODE;
    IF EXISTS (SELECT FROM veo_routing.pages WHERE route_writes)
       OR (p_owner IS NOT NULL AND NOT EXISTS(SELECT FROM veo_routing.destinations WHERE id=p_owner))
    THEN RAISE EXCEPTION 'Bucket cannot be reassigned'; END IF;
    UPDATE veo_routing.buckets SET owner_id=p_owner,generation=generation+1
        WHERE slot=p_slot AND generation=p_generation AND owner_id IS DISTINCT FROM p_owner
        RETURNING generation INTO STRICT next_generation;
    RETURN next_generation;
END $$;
REVOKE ALL ON FUNCTION veo_routing.assign_bucket(integer,bigint,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
