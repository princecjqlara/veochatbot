-- Every write invalidates the published snapshot transactionally. A bounded
-- set of transaction buckets avoids an unbounded journal on the primary.
CREATE TABLE veo_placement.read_dirty (bucket int PRIMARY KEY CHECK(bucket BETWEEN 0 AND 4095));
ALTER TABLE veo_placement.read_dirty ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON veo_placement.read_dirty FROM PUBLIC,anon,authenticated,service_role,authenticator;
CREATE FUNCTION veo_placement.invalidate_read() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog AS $$
BEGIN
    INSERT INTO veo_placement.read_dirty VALUES ((txid_current()%4096)::int)
        ON CONFLICT(bucket) DO UPDATE SET bucket=excluded.bucket;
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION veo_placement.invalidate_read() FROM PUBLIC,anon,authenticated,service_role,authenticator;
CREATE TRIGGER veo_contact_snapshot_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.contacts
    FOR EACH STATEMENT EXECUTE FUNCTION veo_placement.invalidate_read();
CREATE TRIGGER veo_contact_tenant_changed AFTER UPDATE OF veo_tenant_id ON public.pages
    FOR EACH STATEMENT EXECUTE FUNCTION veo_placement.invalidate_read();
INSERT INTO veo_placement.read_dirty VALUES(0);

CREATE FUNCTION public.veo_contact_read_start(p_actor uuid,p_page uuid,p_search text,p_take int)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
SET jit=off SET statement_timeout='5s' AS $$
DECLARE s jsonb; tenant uuid; pages uuid[]; extra uuid[]; tickets jsonb; local_rows jsonb;
BEGIN
    IF p_actor IS NULL OR p_search IS NULL OR length(p_search)>200 OR p_take IS NULL OR p_take NOT BETWEEN 1 AND 125
    THEN RAISE EXCEPTION 'Invalid contact search'; END IF;
    s:=public.veo_access_context(p_actor);
    IF s IS NULL OR s ? 'suspension' OR s->>'user_id' IS DISTINCT FROM p_actor::text OR s->>'launch_at' IS NULL
        OR s->>'tenant_id' IS NULL OR jsonb_typeof(s->'page_ids') IS DISTINCT FROM 'array'
        OR (p_page IS NOT NULL AND public.veo_can_page(p_actor,p_page) IS NOT TRUE)
    THEN RAISE EXCEPTION 'Contact access denied' USING ERRCODE='42501'; END IF;
    tenant:=(s->>'tenant_id')::uuid;
    pages:=ARRAY(SELECT DISTINCT value::uuid FROM jsonb_array_elements_text(s->'page_ids')
        WHERE p_page IS NULL OR value::uuid=p_page);
    IF (p_page IS NOT NULL AND cardinality(pages)<>1) OR EXISTS(SELECT FROM unnest(pages) id0
        WHERE NOT EXISTS(SELECT FROM public.pages p WHERE p.id=id0 AND p.veo_enabled AND p.veo_tenant_id=tenant))
    THEN RAISE EXCEPTION 'Invalid page scope' USING ERRCODE='42501'; END IF;
    IF EXISTS(SELECT FROM veo_placement.read_dirty) OR
        NOT EXISTS(SELECT FROM veo_placement.contact_watch WHERE enabled AND sampled>now()-interval '15 minutes'
            AND verified>now()-interval '26 hours') OR (SELECT count(*) FROM veo_placement.read_keys WHERE receipt IS NOT NULL)<>2
        OR EXISTS(SELECT FROM veo_fence.slots WHERE active OR generation<>1)
        OR (SELECT count(*) FROM pg_trigger WHERE tgfoid='veo_placement.invalidate_read()'::regprocedure
            AND tgenabled='O' AND tgrelid IN ('public.contacts'::regclass,'public.pages'::regclass))<>2
    THEN RETURN NULL; END IF;
    extra:=ARRAY(SELECT d.contact_id FROM public.veo_contact_details d JOIN public.contacts c ON c.id=d.contact_id
        WHERE p_search<>'' AND c.page_id=ANY(pages) AND EXISTS(SELECT FROM jsonb_each_text(coalesce(d.fields,'{}')) f
            WHERE strpos(lower(f.value),lower(p_search))>0) LIMIT 501);
    IF cardinality(extra)>500 THEN RETURN NULL; END IF;
    local_rows:=veo_placement.search_slice(tenant,pages,p_search,extra,p_take,1);
    WITH payload AS MATERIALIZED (
        SELECT peer,secret,jsonb_build_object('v',1,'peer',peer,'receipt',receipt,'actor',p_actor,
            'tenant',tenant,'pages',pages,'extra',extra,'term',p_search,'take',p_take,
            'expires',floor(extract(epoch FROM statement_timestamp()))::bigint+12)::text body
        FROM veo_placement.read_keys
    ) SELECT jsonb_agg(jsonb_build_object('peer',peer,'body',body,'mac',
        encode(extensions.hmac(convert_to(body,'UTF8'),secret,'sha256'),'hex')) ORDER BY peer)
        INTO tickets FROM payload;
    RETURN jsonb_build_object('local',local_rows,'tickets',tickets,'actor',p_actor,'tenant',tenant);
END $$;
REVOKE ALL ON FUNCTION public.veo_contact_read_start(uuid,uuid,text,int) FROM PUBLIC,anon,authenticated,authenticator;
GRANT EXECUTE ON FUNCTION public.veo_contact_read_start(uuid,uuid,text,int) TO service_role;
