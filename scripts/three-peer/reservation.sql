-- Offline prototype. Load fence.sql first. The trusted writer supplies the exact
-- app_private.veo_calendar_pack_mid(mid) or convert_to(lower(btrim(reference)), 'UTF8')
-- from the source SQL. Keep the same version and collation on each peer.
BEGIN;
CREATE SCHEMA veo_reservation;
REVOKE ALL ON SCHEMA veo_reservation FROM PUBLIC, anon, authenticated, service_role;

-- The hash selects the owning slot only. Uniqueness uses the full original key.
CREATE FUNCTION veo_reservation.slot(p_kind text, p_page uuid, p_key bytea)
RETURNS integer LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
    SELECT get_byte(h, 0) * 4 + (get_byte(h, 1) >> 6)
    FROM (SELECT sha256(convert_to('veo/reservation/v1/' || p_kind || '/', 'UTF8')
        || uuid_send(p_page) || p_key) AS h) d
$$;

CREATE TABLE veo_reservation.claims (
    kind text NOT NULL CHECK (kind IN ('calendar_mid', 'payment_ref')),
    page_id uuid NOT NULL,
    key_bytes bytea NOT NULL CHECK (octet_length(key_bytes) > 0),
    operation_id uuid NOT NULL,
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    confirmed_at timestamptz,
    PRIMARY KEY (kind, page_id, key_bytes)
);

-- Bind one stable operation and its canonical business intent (including the
-- subject) to this key. A global request-ID constraint needs its own key owner.
-- Commit the reservation before submitting work. On a pending retry, reconcile
-- the same operation with the business peer's durable receipt and local outbox.
CREATE FUNCTION veo_reservation.reserve(p_kind text, p_page uuid, p_key bytea,
    p_operation uuid, p_fingerprint bytea, p_peer integer, p_generation bigint)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    done boolean;
BEGIN
    PERFORM veo_fence.lock_write(veo_reservation.slot(p_kind, p_page, p_key), p_peer, p_generation);
    INSERT INTO veo_reservation.claims (kind, page_id, key_bytes, operation_id, fingerprint)
        VALUES (p_kind, p_page, p_key, p_operation, p_fingerprint)
        ON CONFLICT (kind, page_id, key_bytes) DO NOTHING;
    IF FOUND THEN RETURN 'reserved'; END IF;

    -- The unique index arbitrates racing inserts. Lock the winner in a fresh
    -- READ COMMITTED statement. Retry serialization failures as a whole.
    SELECT confirmed_at IS NOT NULL INTO done
        FROM veo_reservation.claims
        WHERE kind = p_kind AND page_id = p_page AND key_bytes = p_key
          AND operation_id = p_operation AND fingerprint = p_fingerprint
        FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Reservation conflict' USING ERRCODE = '23505'; END IF;
    RETURN CASE WHEN done THEN 'confirmed' ELSE 'pending' END;
END $$;

-- Only a trusted reconciler with a verified committed business receipt may
-- confirm. An ambiguous result stays pending indefinitely, including on handoff.
CREATE FUNCTION veo_reservation.confirm(p_kind text, p_page uuid, p_key bytea,
    p_operation uuid, p_fingerprint bytea, p_peer integer, p_generation bigint)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    PERFORM veo_fence.lock_write(veo_reservation.slot(p_kind, p_page, p_key), p_peer, p_generation);
    UPDATE veo_reservation.claims SET confirmed_at = clock_timestamp()
        WHERE kind = p_kind AND page_id = p_page AND key_bytes = p_key
          AND operation_id = p_operation AND fingerprint = p_fingerprint AND confirmed_at IS NULL;
    IF NOT FOUND THEN
        PERFORM 1 FROM veo_reservation.claims
            WHERE kind = p_kind AND page_id = p_page AND key_bytes = p_key
              AND operation_id = p_operation AND fingerprint = p_fingerprint AND confirmed_at IS NOT NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'Missing or conflicting reservation'; END IF;
    END IF;
    RETURN 'confirmed';
END $$;

REVOKE ALL ON ALL TABLES IN SCHEMA veo_reservation FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA veo_reservation FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
