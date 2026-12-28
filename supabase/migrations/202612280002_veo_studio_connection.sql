BEGIN;
SET LOCAL lock_timeout='1s';
CREATE TABLE public.veo_studio_connections (
    tenant_id uuid PRIMARY KEY REFERENCES public.veo_tenants(id),
    url text NOT NULL CHECK(length(url) BETWEEN 25 AND 300),
    sealed text NOT NULL CHECK(length(sealed) BETWEEN 50 AND 4000),
    revision integer NOT NULL CHECK(revision>0),
    updated_by uuid NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.veo_studio_connections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.veo_studio_connections FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.veo_studio_connections TO service_role;

CREATE FUNCTION public.veo_store_studio_connection(p_actor uuid,p_tenant uuid,p_revision integer,p_url text,p_sealed text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE next_revision integer;
BEGIN
    IF NOT EXISTS (
        SELECT FROM veo_tenants t JOIN veo_accounts a ON a.user_id=t.owner_id AND a.tenant_id=t.id
        WHERE t.id=p_tenant AND t.owner_id=p_actor AND t.launch_at IS NOT NULL AND a.active AND a.role='owner'
        AND veo_member_suspension(p_actor) IS NULL FOR SHARE OF t,a
    ) THEN RAISE EXCEPTION 'Active owner required' USING ERRCODE='42501'; END IF;
    IF p_revision=0 THEN
        INSERT INTO veo_studio_connections(tenant_id,url,sealed,revision,updated_by)
          VALUES(p_tenant,p_url,p_sealed,1,p_actor)
          ON CONFLICT DO NOTHING RETURNING revision INTO next_revision;
    ELSE
        UPDATE veo_studio_connections SET url=p_url,sealed=p_sealed,revision=revision+1,updated_by=p_actor,updated_at=now()
          WHERE tenant_id=p_tenant AND revision=p_revision RETURNING revision INTO next_revision;
    END IF;
    IF next_revision IS NULL THEN RAISE EXCEPTION 'Refresh settings' USING ERRCODE='40001'; END IF;
    INSERT INTO veo_audit(tenant_id,actor_id,action,entity_id,after_value,reason)
        VALUES(p_tenant,p_actor,'studio_connection',p_tenant,jsonb_build_object('revision',next_revision),'Studio API connection saved');
    RETURN next_revision;
END $$;
REVOKE ALL ON FUNCTION public.veo_store_studio_connection(uuid,uuid,integer,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_store_studio_connection(uuid,uuid,integer,text,text) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
