-- Peer-local fact collection. One scoped Manila day per request.
BEGIN;
CREATE FUNCTION public.veo_peer_report(p_peer integer,p_actor uuid,p_tenant uuid,p_pages uuid[],
    p_from timestamptz,p_to timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC'
SET statement_timeout='5s' SET jit=off AS $$
DECLARE
    scope jsonb;
    assignment jsonb;
    facts jsonb;
    missing boolean;
BEGIN
    IF p_actor IS NULL OR p_tenant IS NULL OR coalesce(cardinality(p_pages),0)<1
       OR p_from IS NULL OR p_to IS NULL OR NOT isfinite(p_from) OR NOT isfinite(p_to)
       OR p_to-p_from<>interval '24 hours' OR (p_from AT TIME ZONE 'Asia/Manila')::time<>time '00:00'
       OR NOT EXISTS(SELECT FROM veo_fence.identity WHERE peer=p_peer)
    THEN RAISE EXCEPTION 'Invalid peer report'; END IF;
    scope:=public.veo_scope(p_actor);
    IF scope->>'tenant_id' IS DISTINCT FROM p_tenant::text OR scope->>'launch_at' IS NULL
       OR coalesce(scope->>'role','') NOT IN ('owner','team_leader')
       OR jsonb_typeof(scope->'page_ids') IS DISTINCT FROM 'array'
       OR (SELECT count(*) FROM public.pages p WHERE p.id=ANY(p_pages) AND p.veo_enabled
           AND p.veo_tenant_id=p_tenant AND (scope->'page_ids') ? p.id::text)<>cardinality(p_pages)
    THEN RAISE EXCEPTION 'Report access denied' USING ERRCODE='42501'; END IF;
    SELECT jsonb_agg(jsonb_build_object('slot',slot,'generation',generation) ORDER BY slot)
    INTO assignment FROM (SELECT slot,generation FROM veo_fence.slots
        WHERE active AND peer=p_peer ORDER BY slot FOR SHARE) local_slots;
    IF assignment IS NULL THEN RAISE EXCEPTION 'No local slots'; END IF;
    WITH conversations AS MATERIALIZED (
        SELECT m.page_id AS page,app_private.veo_calendar_unpack_psid(m.client_psid) AS psid,
            count(*) FILTER(WHERE NOT m.outbound) AS inbound,count(*) FILTER(WHERE m.outbound) AS outbound,
            min(m.occurred_at) AS first_at,max(m.occurred_at) AS last_at
        FROM app_private.veo_calendar_messages_compact m
        WHERE m.page_id=ANY(p_pages) AND m.occurred_at>=greatest(p_from,(scope->>'launch_at')::timestamptz)
            AND m.occurred_at<p_to GROUP BY m.page_id,m.client_psid
    ), resolved AS (
        SELECT c.*,s.slot,s.generation FROM conversations c LEFT JOIN veo_fence.slots s
            ON s.slot=veo_routing.slot(p_tenant,c.page,c.psid) AND s.peer=p_peer AND s.active
    )
    SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY page,psid),'[]'),bool_or(slot IS NULL)
        INTO facts,missing FROM resolved r;
    IF missing THEN RAISE EXCEPTION 'Nonlocal conversation'; END IF;
    RETURN jsonb_build_object('peer',p_peer,'actor',p_actor,'tenant',p_tenant,'pages',p_pages,
        'from',p_from,'to',p_to,'launch_at',(scope->>'launch_at')::timestamptz,'complete',true,'slots',assignment,'rows',facts);
END $$;
REVOKE ALL ON FUNCTION public.veo_peer_report(integer,uuid,uuid,uuid[],timestamptz,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_peer_report(integer,uuid,uuid,uuid[],timestamptz,timestamptz) TO service_role;
COMMIT;
