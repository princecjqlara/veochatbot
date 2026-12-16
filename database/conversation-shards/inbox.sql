BEGIN;
SET LOCAL lock_timeout='500ms';
CREATE TABLE veo_messages.inbox(
    handle bytea PRIMARY KEY CHECK(octet_length(handle)=32),
    sealed bytea NOT NULL CHECK(octet_length(sealed) BETWEEN 29 AND 262144)
);
REVOKE ALL ON veo_messages.inbox FROM PUBLIC,anon,authenticated,service_role;

-- Immutable. The client authenticates the returned original on every retry.
CREATE FUNCTION public.veo_sealed_inbox(p_owner uuid,p_batch jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
SET statement_timeout='5s' SET lock_timeout='1s' AS $$
DECLARE result jsonb;
BEGIN
    IF NOT EXISTS(SELECT FROM veo_messages.identity WHERE id=p_owner)
        OR jsonb_typeof(p_batch) IS DISTINCT FROM 'array'
        OR jsonb_array_length(p_batch) NOT BETWEEN 1 AND 50
        OR octet_length(p_batch::text)>8388608
    THEN RAISE EXCEPTION 'Invalid inbox batch'; END IF;
    INSERT INTO veo_messages.inbox(handle,sealed)
        SELECT decode(item->>'id','hex'),decode(item->>'body','hex')
        FROM jsonb_array_elements(p_batch) item WHERE item ? 'body' ORDER BY 1
        ON CONFLICT DO NOTHING;
    SELECT coalesce(jsonb_object_agg(item->>'id',encode(i.sealed,'hex')),'{}') INTO result
    FROM jsonb_array_elements(p_batch) item JOIN veo_messages.inbox i ON i.handle=decode(item->>'id','hex');
    IF (SELECT count(*) FROM jsonb_object_keys(result))<>jsonb_array_length(p_batch)
       THEN RAISE EXCEPTION 'Incomplete inbox batch'; END IF;
    RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.veo_sealed_inbox(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_sealed_inbox(uuid,jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
