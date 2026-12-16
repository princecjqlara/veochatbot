-- Install separately in each message database. Its fixed identity
-- prevents a misconfigured client from writing to another destination.
BEGIN;
CREATE SCHEMA veo_messages;
REVOKE ALL ON SCHEMA veo_messages FROM PUBLIC;
CREATE TABLE veo_messages.identity (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    id uuid UNIQUE NOT NULL
);
CREATE TABLE veo_messages.events (
    seq bigint PRIMARY KEY,
    tenant_id uuid NOT NULL, page_id uuid NOT NULL, psid text NOT NULL,
    event_key text NOT NULL UNIQUE, envelope jsonb NOT NULL
);
CREATE INDEX conversation_history ON veo_messages.events(tenant_id,page_id,psid,seq);

-- Same function for immutable writes, retry readback, and queue hydration.
-- A read omits "event". Mismatched or missing identities abort the whole group.
CREATE FUNCTION veo_messages.resolve(batch jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE r jsonb; destination uuid; original jsonb; result jsonb:='[]';
BEGIN
    SELECT id INTO STRICT destination FROM veo_messages.identity;
    IF jsonb_typeof(batch) IS DISTINCT FROM 'array' OR jsonb_array_length(batch)>50
    THEN RAISE EXCEPTION 'Invalid delivery batch'; END IF;
    FOR r IN SELECT value FROM jsonb_array_elements(batch) ORDER BY (value->>'seq')::bigint LOOP
        IF (r->>'owner')::uuid IS DISTINCT FROM destination THEN RAISE EXCEPTION 'Wrong destination'; END IF;
        IF r ? 'event' THEN
            INSERT INTO veo_messages.events(seq,tenant_id,page_id,psid,event_key,envelope)
            VALUES((r->>'seq')::bigint,(r->>'tenant')::uuid,(r->>'page')::uuid,
                   r->>'peer',r->>'key',r->'event') ON CONFLICT (seq) DO NOTHING;
        END IF;
        SELECT envelope INTO STRICT original FROM veo_messages.events
        WHERE seq=(r->>'seq')::bigint AND tenant_id=(r->>'tenant')::uuid
          AND page_id=(r->>'page')::uuid AND psid=r->>'peer' AND event_key=r->>'key'
          AND envelope->>'p_key'=event_key
          AND sha256(convert_to(envelope::text,'UTF8'))=decode(r->>'digest','hex');
        result:=result||jsonb_build_object('seq',r->>'seq','event',original);
    END LOOP;
    RETURN result;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA veo_messages FROM PUBLIC;
COMMIT;
