CREATE FUNCTION public.veo_contact_read_slice(p_body text,p_mac text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
SET jit=off SET statement_timeout='5s' AS $$
DECLARE t jsonb; local_peer int; current_digest text; expected text;
BEGIN
    IF p_body IS NULL OR octet_length(p_body)>65536 OR p_mac IS NULL OR length(p_mac)<>64
    THEN RAISE EXCEPTION 'Invalid contact ticket' USING ERRCODE='42501'; END IF;
    SELECT k.peer,r.digest,encode(extensions.hmac(convert_to(p_body,'UTF8'),k.secret,'sha256'),'hex')
        INTO STRICT local_peer,current_digest,expected
        FROM veo_placement.read_keys k JOIN veo_fence.identity i USING(peer)
        JOIN veo_placement.contact_receipt r USING(peer)
        JOIN veo_placement.planned_slots p ON p.scope='contact' AND p.peer=k.peer AND p.plan_id=r.plan_id;
    IF expected IS DISTINCT FROM p_mac THEN RAISE EXCEPTION 'Invalid contact ticket' USING ERRCODE='42501'; END IF;
    t:=p_body::jsonb;
    IF (t->>'peer')::int IS DISTINCT FROM local_peer OR t->>'v' IS DISTINCT FROM '1'
        OR t->>'receipt' IS DISTINCT FROM current_digest OR t->>'actor' IS NULL
        OR ((t->>'expires')::bigint BETWEEN extract(epoch FROM statement_timestamp())
            AND extract(epoch FROM statement_timestamp())+20) IS NOT TRUE
        OR EXISTS(SELECT FROM veo_fence.slots WHERE active OR generation<>1)
    THEN RAISE EXCEPTION 'Contact snapshot unavailable'; END IF;
    RETURN veo_placement.search_slice((t->>'tenant')::uuid,ARRAY(SELECT jsonb_array_elements_text(t->'pages')::uuid),
        t->>'term',ARRAY(SELECT jsonb_array_elements_text(t->'extra')::uuid),(t->>'take')::int,local_peer);
END $$;
REVOKE ALL ON FUNCTION public.veo_contact_read_slice(text,text) FROM PUBLIC,anon,authenticated,authenticator;
GRANT EXECUTE ON FUNCTION public.veo_contact_read_slice(text,text) TO service_role;
