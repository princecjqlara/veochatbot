BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='8s';
-- Most contacts have no orders. Check existence and access in the same
-- snapshot. Once an order appears the normal revision guard applies again.
DO $patch$
DECLARE
    def text:=pg_get_functiondef('public.veo_customer_route(uuid,uuid,boolean)'::regprocedure);
    anchor text:=$old$    revision:=veo_routing.financial_revision(cust.id,cust.page_id,cust.tenant,cust.pipeline_stage::text);$old$;
    empty_case text:=$new$    IF NOT p_build AND NOT EXISTS(SELECT FROM public.veo_orders o WHERE o.contact_id=cust.id)
        AND NOT EXISTS(SELECT FROM public.veo_closed_deals d WHERE d.contact_id=cust.id AND d.voided_at IS NULL)
    THEN
        RETURN jsonb_build_object('customer',cust.id,'page',cust.page_id,'tenant',cust.tenant,
            'slot',placement.slot,'owner',placement.owner_id,'generation',placement.generation::text,
            'empty',true,'body','{"orders":[],"payments":[],"closed_deals":[]}'::text,
            'workers',coalesce((SELECT jsonb_agg(id ORDER BY id) FROM public.veo_branch(p_actor) id),'[]'::jsonb));
    END IF;
$new$;
BEGIN
    IF strpos(def,anchor)=0 OR strpos(def,'public.veo_can_page(p_actor,p.id)')=0
       OR strpos(def,'public.veo_branch(p_actor)')=0
    THEN RAISE EXCEPTION 'Unexpected customer reader'; END IF;
    EXECUTE replace(def,anchor,empty_case||anchor);
END $patch$;
REVOKE ALL ON FUNCTION public.veo_customer_route(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_customer_route(uuid,uuid,boolean) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
