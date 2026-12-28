-- Offline prototype. A trusted local writer must derive the slot from the
-- subject and call lock_write inside the SAME transaction as its changes.
BEGIN;
CREATE SCHEMA veo_fence;
REVOKE ALL ON SCHEMA veo_fence FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE veo_fence.identity (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    peer integer UNIQUE NOT NULL CHECK (peer BETWEEN 1 AND 3)
);
CREATE TABLE veo_fence.slots (
    slot integer PRIMARY KEY CHECK (slot BETWEEN 0 AND 1023),
    peer integer NOT NULL REFERENCES veo_fence.identity(peer),
    generation bigint NOT NULL CHECK (generation > 0),
    active boolean NOT NULL
);

-- Only the transfer operator may activate a verified destination. A frozen
-- generation remains spent, even when this slot later returns to this peer.
CREATE FUNCTION veo_fence.activate(p_slot integer, p_peer integer, p_generation bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    INSERT INTO veo_fence.slots AS s (slot, peer, generation, active)
        VALUES (p_slot, p_peer, p_generation, true)
    ON CONFLICT (slot) DO UPDATE SET generation = excluded.generation, active = true
        WHERE NOT s.active AND s.peer = excluded.peer AND s.generation < excluded.generation;
    IF NOT FOUND THEN RAISE EXCEPTION 'Rejected slot activation'; END IF;
END $$;

CREATE FUNCTION veo_fence.lock_write(p_slot integer, p_peer integer, p_generation bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    -- SHARE permits other writers but conflicts with freeze's UPDATE.
    -- KEY SHARE would permit a non-key update of active.
    PERFORM 1 FROM veo_fence.slots
        WHERE slot = p_slot AND peer = p_peer AND generation = p_generation AND active
        FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Stale or inactive route'; END IF;
END $$;

CREATE FUNCTION veo_fence.freeze(p_slot integer, p_peer integer, p_generation bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    UPDATE veo_fence.slots SET active = false
        WHERE slot = p_slot AND peer = p_peer AND generation = p_generation AND active;
    IF NOT FOUND THEN RAISE EXCEPTION 'Rejected slot freeze'; END IF;
END $$;

REVOKE ALL ON ALL TABLES IN SCHEMA veo_fence FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA veo_fence FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
