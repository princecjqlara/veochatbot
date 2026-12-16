BEGIN;
SET LOCAL lock_timeout='500ms';
CREATE TABLE veo_messages.customer_profiles (
    handle bytea PRIMARY KEY CHECK(octet_length(handle)=32),
    stamp bytea NOT NULL CHECK(octet_length(stamp)=32),
    sealed bytea NOT NULL CHECK(octet_length(sealed) BETWEEN 29 AND 262144)
);
REVOKE ALL ON veo_messages.customer_profiles FROM PUBLIC,anon,authenticated,service_role;

-- Only one encrypted projection per customer. A late refresh cannot replace a
-- more recent write. A changed Core revision always forces a fresh read.
CREATE FUNCTION public.veo_customer_projection(p_owner uuid,p_handle text,p_stamp text,
    p_expected text DEFAULT NULL,p_body text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE k bytea:=decode(p_handle,'hex'); v bytea:=decode(p_stamp,'hex'); r veo_messages.customer_profiles;
BEGIN
    IF NOT EXISTS(SELECT FROM veo_messages.identity WHERE id=p_owner)
       OR octet_length(k) IS DISTINCT FROM 32 OR octet_length(v) IS DISTINCT FROM 32
    THEN RAISE EXCEPTION 'Invalid owner or lookup'; END IF;
    IF p_body IS NOT NULL THEN
        IF p_expected IS NULL THEN
            INSERT INTO veo_messages.customer_profiles(handle,stamp,sealed)
            VALUES(k,v,decode(p_body,'hex')) ON CONFLICT DO NOTHING;
        ELSE
            UPDATE veo_messages.customer_profiles SET stamp=v,sealed=decode(p_body,'hex')
            WHERE handle=k AND stamp=decode(p_expected,'hex') AND stamp<>v;
        END IF;
    END IF;
    SELECT * INTO r FROM veo_messages.customer_profiles WHERE handle=k;
    RETURN jsonb_build_object('stamp',encode(r.stamp,'hex'),
        'body',CASE WHEN r.stamp=v THEN encode(r.sealed,'hex') END);
END $$;
REVOKE ALL ON FUNCTION public.veo_customer_projection(uuid,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_customer_projection(uuid,text,text,text,text) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
