BEGIN;
CREATE TABLE veo_messages.history (
    lookup bytea PRIMARY KEY CHECK(octet_length(lookup)=32),
    batch uuid NOT NULL,
    sealed bytea NOT NULL CHECK(octet_length(sealed) BETWEEN 29 AND 262144)
);
CREATE INDEX history_batch ON veo_messages.history(batch);
REVOKE ALL ON SCHEMA veo_messages FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA veo_messages FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA veo_messages FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.veo_read_sealed_event(p_owner uuid,p_batch uuid,p_lookup text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
    SELECT encode(h.sealed,'hex') FROM veo_messages.history h
    WHERE h.batch=p_batch AND h.lookup=decode(p_lookup,'hex')
        AND EXISTS (SELECT FROM veo_messages.identity WHERE id=p_owner)
$$;
REVOKE ALL ON FUNCTION public.veo_read_sealed_event(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_read_sealed_event(uuid,uuid,text) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
