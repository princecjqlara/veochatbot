-- Database 2 only. The operator verifies the owner, backup and original RPC
-- signatures and holds the history write lock in the enclosing transaction.
CREATE TABLE veo_messages.history_blocks (
    batch uuid NOT NULL,
    bucket smallint NOT NULL CHECK (bucket BETWEEN 0 AND 31),
    items bytea[] NOT NULL CHECK (cardinality(items) BETWEEN 1 AND 10000),
    PRIMARY KEY (batch,bucket)
);
ALTER TABLE veo_messages.history_blocks ALTER COLUMN items SET STORAGE EXTERNAL;
REVOKE ALL ON veo_messages.history_blocks FROM PUBLIC,anon,authenticated,service_role;

CREATE VIEW veo_messages.history_all AS
    SELECT lookup,batch,sealed FROM veo_messages.history
    UNION ALL
    SELECT substring(item FOR 32),b.batch,substring(item FROM 33)
      FROM veo_messages.history_blocks b CROSS JOIN LATERAL unnest(b.items) item;
REVOKE ALL ON veo_messages.history_all FROM PUBLIC,anon,authenticated,service_role;

-- The lookup is already a keyed 32-byte digest. The prefix selects one block.
-- Always compare the full digest and batch before returning any ciphertext.
CREATE FUNCTION veo_messages.history_value(p_batch uuid,p_key bytea) RETURNS bytea
LANGUAGE sql STABLE STRICT SET search_path=pg_catalog AS $$
    SELECT CASE WHEN octet_length(p_key)=32 THEN COALESCE(
        (SELECT sealed FROM veo_messages.history WHERE lookup=p_key AND batch=p_batch),
        (SELECT substring(item FROM 33)
            FROM veo_messages.history_blocks b CROSS JOIN LATERAL unnest(b.items) item
            WHERE b.batch=p_batch AND b.bucket=(get_byte(p_key,0)>>3)
              AND substring(item FOR 32)=p_key)
    ) END
$$;
REVOKE ALL ON FUNCTION veo_messages.history_value(uuid,bytea) FROM PUBLIC,anon,authenticated,service_role;

-- Keep live writes on the original table. Exact retries are harmless. Forbid
-- conflicting lookups and appending to any immutable archived batch.
CREATE FUNCTION veo_messages.guard_packed_history() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF octet_length(NEW.lookup)<>32 THEN RAISE EXCEPTION 'Invalid lookup'; END IF;
    IF EXISTS (SELECT FROM veo_messages.history_blocks WHERE batch=NEW.batch) THEN
        IF veo_messages.history_value(NEW.batch,NEW.lookup)=NEW.sealed THEN RETURN NULL; END IF;
        RAISE EXCEPTION 'Immutable archive batch' USING ERRCODE='23505';
    END IF;
    IF EXISTS (SELECT FROM veo_messages.history_blocks b CROSS JOIN LATERAL unnest(b.items) item
               WHERE b.bucket=(get_byte(NEW.lookup,0)>>3) AND substring(item FOR 32)=NEW.lookup) THEN
        RAISE EXCEPTION 'Archived lookup already exists' USING ERRCODE='23505';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION veo_messages.guard_packed_history() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER immutable_history BEFORE INSERT OR UPDATE ON veo_messages.history
    FOR EACH ROW EXECUTE FUNCTION veo_messages.guard_packed_history();

CREATE OR REPLACE FUNCTION public.veo_read_sealed_event(p_owner uuid,p_batch uuid,p_lookup text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
    SELECT encode(veo_messages.history_value(p_batch,decode(p_lookup,'hex')),'hex')
      WHERE p_lookup ~ '^[a-f0-9]{64}$' AND EXISTS (SELECT FROM veo_messages.identity WHERE id=p_owner)
$$;
CREATE OR REPLACE FUNCTION public.veo_read_sealed_batch(p_owner uuid,p_items jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb;
BEGIN
    IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 25
       OR NOT EXISTS (SELECT FROM veo_messages.identity WHERE id=p_owner)
    THEN RAISE EXCEPTION 'Invalid history request'; END IF;
    WITH records AS MATERIALIZED (
        SELECT r.id,veo_messages.history_value(r.batch,decode(r.id,'hex')) AS sealed
        FROM jsonb_to_recordset(p_items) r(id text,batch uuid)
        WHERE r.id ~ '^[a-f0-9]{64}$'
    )
    SELECT jsonb_object_agg(id,encode(sealed,'hex')) INTO result FROM records WHERE sealed IS NOT NULL;
    IF result IS NULL OR (SELECT count(*) FROM jsonb_object_keys(result))<>jsonb_array_length(p_items)
    THEN RAISE EXCEPTION 'Missing history'; END IF;
    RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.veo_read_sealed_event(uuid,uuid,text),public.veo_read_sealed_batch(uuid,jsonb)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_read_sealed_event(uuid,uuid,text),public.veo_read_sealed_batch(uuid,jsonb)
    TO service_role;
