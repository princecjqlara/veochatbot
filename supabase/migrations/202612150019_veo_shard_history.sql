BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='8s';

-- Only published conversations are readable. The inbox is retained through
-- rollback and remains the source for exports and demographic projections.
CREATE TABLE veo_routing.history (
    lane_id bigint PRIMARY KEY REFERENCES veo_routing.lanes(id),
    batch uuid NOT NULL,
    through_at timestamptz NOT NULL,
    rows_verified integer NOT NULL CHECK(rows_verified>0),
    published_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON veo_routing.history FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION veo_routing.history_peer(body jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
BEGIN
    RETURN veo_routing.peer(body);
EXCEPTION WHEN raise_exception OR invalid_parameter_value THEN RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION veo_routing.history_peer(jsonb) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.veo_shard_record(p_actor uuid,p_page uuid,p_key text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
SET timezone='UTC' SET datestyle='ISO, MDY' AS $$
DECLARE result jsonb;
BEGIN
    IF NOT EXISTS (SELECT FROM public.veo_accounts a JOIN public.pages p ON p.veo_tenant_id=a.tenant_id
        WHERE a.user_id=p_actor AND a.active AND a.role='owner' AND p.id=p_page
          AND p.veo_enabled AND public.veo_can_page(p_actor,p_page))
    THEN RAISE EXCEPTION 'Owner access required' USING ERRCODE='42501'; END IF;
    SELECT jsonb_build_object('owner',l.owner_id,'tenant',l.tenant_id,'page',l.page_id,
        'batch',h.batch,'digest',encode(sha256(convert_to(row_to_json(i)::text,'UTF8')),'hex'))
    INTO result FROM public.veo_event_inbox i
    JOIN public.pages p ON p.id=i.page_id
    JOIN veo_routing.lanes l ON l.page_id=p.id AND l.tenant_id=p.veo_tenant_id
        AND l.psid=veo_routing.history_peer(i.payload)
    JOIN veo_routing.history h ON h.lane_id=l.id AND i.received_at<=h.through_at
    WHERE i.page_id=p_page AND i.event_key=p_key AND i.status='done' AND i.last_error IS NULL
        AND i.lease_until IS NULL AND i.payload#>>'{entry,0,id}'=p.fb_page_id;
    RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.veo_shard_record(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_shard_record(uuid,uuid,text) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
