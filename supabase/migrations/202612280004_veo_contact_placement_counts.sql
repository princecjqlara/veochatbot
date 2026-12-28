BEGIN;
SET LOCAL lock_timeout='500ms';
-- Run only on explicit Head request. Return no contact keys or destination identifiers.
CREATE FUNCTION public.veo_contact_placement_counts(p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp SET jit=off AS $$
DECLARE workspace uuid;
BEGIN
    SELECT t.id INTO workspace FROM public.veo_tenants t JOIN public.veo_accounts a
        ON a.tenant_id=t.id AND a.user_id=t.owner_id
        WHERE t.owner_id=p_actor AND a.active AND a.role='owner' AND t.launch_at IS NOT NULL
        AND public.veo_member_suspension(p_actor) IS NULL;
    IF workspace IS NULL THEN RAISE EXCEPTION 'Active owner required' USING ERRCODE='42501'; END IF;
    RETURN (WITH routes AS (
        SELECT l.id IS NOT NULL AS pinned,
            CASE WHEN l.id IS NOT NULL THEN l.owner_id ELSE b.owner_id END AS dest
        FROM public.pages p JOIN public.contacts c ON c.page_id=p.id
        LEFT JOIN veo_routing.lanes l ON l.tenant_id=p.veo_tenant_id AND l.page_id=p.id AND l.psid=c.psid
        LEFT JOIN veo_routing.buckets b ON b.slot=veo_routing.slot(p.veo_tenant_id,p.id,c.psid)
        WHERE p.veo_tenant_id=workspace
    ) SELECT jsonb_build_object(
        'total',count(*),'pinned',count(*) FILTER(WHERE pinned),
        'local',count(*) FILTER(WHERE dest IS NULL),
        'second',count(*) FILTER(WHERE dest='b84e87ab-c189-4137-b315-27a3a8261e71'),
        'third',count(*) FILTER(WHERE dest='344244fa-fc9d-4d63-8811-bee86d593d57')) FROM routes);
END $$;
REVOKE ALL ON FUNCTION public.veo_contact_placement_counts(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_contact_placement_counts(uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
