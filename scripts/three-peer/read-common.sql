-- Server-only contact search during dual storage. These keys are dedicated
-- to short-lived search requests and have no history or write privileges.
CREATE TABLE veo_placement.read_keys (
    peer int PRIMARY KEY CHECK(peer IN (2,3)),
    secret bytea NOT NULL CHECK(octet_length(secret)=32),
    receipt text CHECK(length(receipt)=64)
);
ALTER TABLE veo_placement.read_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON veo_placement.read_keys FROM PUBLIC,anon,authenticated,service_role,authenticator;

CREATE FUNCTION veo_placement.search_slice(tenant uuid,pages uuid[],term text,extra uuid[],take_n int,local_peer int)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog SET timezone='UTC' SET jit=off AS $$
    WITH eligible AS MATERIALIZED (
        SELECT c.id,c.last_interaction_at FROM public.contacts c
        WHERE c.page_id=ANY(pages)
          AND (term='' OR strpos(lower(concat_ws(' ',c.name,c.psid)),lower(term))>0 OR c.id=ANY(extra))
          AND (local_peer<>1 OR veo_routing.slot(tenant,c.page_id,c.psid)=ANY(
              (SELECT slots FROM veo_placement.planned_slots WHERE scope='contact' AND peer=1)::smallint[]))
    ), selected AS MATERIALIZED (
        SELECT id FROM eligible ORDER BY last_interaction_at DESC NULLS LAST,id LIMIT take_n
    )
    SELECT jsonb_build_object('peer',local_peer,'total',(SELECT count(*) FROM eligible),
        'items',coalesce(jsonb_agg(jsonb_build_object('id',c.id,'page_id',c.page_id,'name',c.name,
            'psid',c.psid,'profile_pic',c.profile_pic,'pipeline_stage',c.pipeline_stage,
            'last_interaction_at',c.last_interaction_at,
            'sort_time',coalesce(to_char(c.last_interaction_at,'YYYYMMDDHH24MISSUS'),''))
            ORDER BY c.last_interaction_at DESC NULLS LAST,c.id),'[]'::jsonb))
    FROM selected s JOIN public.contacts c ON c.id=s.id
$$;
REVOKE ALL ON FUNCTION veo_placement.search_slice(uuid,uuid[],text,uuid[],int,int)
    FROM PUBLIC,anon,authenticated,service_role,authenticator;
