BEGIN;
SET LOCAL lock_timeout='500ms';
-- A term is a billing agreement. Only issued orders enter the order ledger.
-- A receipt and its review still control the paid and closed milestones.
CREATE TABLE public.veo_service_terms (
    order_id uuid PRIMARY KEY REFERENCES public.veo_orders(id),
    root_id uuid NOT NULL REFERENCES public.veo_orders(id),
    billing text NOT NULL CHECK(billing IN ('once','monthly','term')),
    service_name text NOT NULL CHECK(length(btrim(service_name)) BETWEEN 1 AND 300),
    starts_on date NOT NULL,
    months integer NOT NULL CHECK(months BETWEEN 1 AND 120),
    unit_minor bigint NOT NULL CHECK(unit_minor BETWEEN 1 AND 1000000000000),
    period_no integer NOT NULL CHECK(period_no BETWEEN 1 AND months),
    UNIQUE(root_id,period_no),
    CHECK((period_no=1)=(root_id=order_id)),
    CHECK(billing='monthly' OR period_no=1),
    CHECK(billing<>'once' OR months=1)
);
ALTER TABLE public.veo_service_terms ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.veo_service_terms FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.veo_service_terms TO service_role;

CREATE FUNCTION public.veo_issue_service_order(p_actor uuid,p_data jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp SET jit=off AS $$
DECLARE
    ctx jsonb; req uuid:=(p_data->>'request_id')::uuid;
    client uuid:=(p_data->>'contact_id')::uuid; seller uuid:=(p_data->>'seller_id')::uuid;
    root uuid:=(p_data->>'root_id')::uuid; period integer:=coalesce((p_data->>'period_no')::integer,1);
    plan public.veo_service_terms; prior public.veo_orders; saved public.veo_orders;
    label text; curr text; amount bigint; issued jsonb;
BEGIN
    IF req IS NULL OR client IS NULL OR seller IS NULL OR period IS NULL THEN
        RAISE EXCEPTION 'Select the client, staff and order' USING ERRCODE='23514';
    END IF;
    ctx:=public.veo_deal_review_context(p_actor,client,seller);
    IF (ctx->>'contact_id')::uuid IS DISTINCT FROM client OR (ctx->>'seller_id')::uuid IS DISTINCT FROM seller
       OR ctx->>'launch_at' IS NULL OR public.veo_member_suspension(seller) IS NOT NULL
    THEN RAISE EXCEPTION 'Seller access unavailable' USING ERRCODE='42501'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(req::text,0));
    IF root IS NOT NULL THEN
        SELECT * INTO prior FROM public.veo_orders WHERE id=root FOR UPDATE;
        IF prior.id IS NULL OR (prior.tenant_id,prior.page_id,prior.contact_id,prior.seller_id)
            IS DISTINCT FROM ((ctx->>'tenant_id')::uuid,(ctx->>'page_id')::uuid,client,seller)
        THEN RAISE EXCEPTION 'Choose this seller and client’s subscription' USING ERRCODE='42501'; END IF;
        SELECT * INTO plan FROM public.veo_service_terms WHERE order_id=root AND period_no=1 AND billing='monthly';
        IF plan.order_id IS NULL OR period NOT BETWEEN 2 AND plan.months
           OR NOT EXISTS(SELECT FROM public.veo_service_terms WHERE root_id=root AND period_no=period-1)
        THEN RAISE EXCEPTION 'Choose the next month within the subscription term' USING ERRCODE='23514'; END IF;
        curr:=prior.currency;
    ELSE
        plan.billing:=p_data->>'billing'; plan.service_name:=btrim(p_data->>'service_name');
        plan.starts_on:=(p_data->>'starts_on')::date; plan.months:=(p_data->>'months')::integer;
        plan.unit_minor:=(p_data->>'unit_minor')::bigint; curr:=p_data->>'currency';
        IF (period=1 AND plan.billing IN ('once','monthly','term') AND length(plan.service_name) BETWEEN 1 AND 300
            AND plan.months BETWEEN 1 AND 120 AND (plan.billing<>'once' OR plan.months=1)
            AND plan.unit_minor BETWEEN 1 AND 1000000000000 AND curr ~ '^[A-Z]{3}$'
            AND plan.starts_on BETWEEN date '1900-01-01' AND date '9998-12-31'
            AND plan.starts_on + make_interval(months=>plan.months) < date '10000-01-01') IS NOT TRUE
        THEN RAISE EXCEPTION 'Check the service, rate, start date and duration' USING ERRCODE='23514'; END IF;
    END IF;
    amount:=plan.unit_minor * CASE WHEN plan.billing='term' THEN plan.months ELSE 1 END;
    IF amount>1000000000000 THEN RAISE EXCEPTION 'Order exceeds the payment limit' USING ERRCODE='23514'; END IF;
    label:=plan.service_name || CASE plan.billing
      WHEN 'once' THEN ' · Service '||to_char(plan.starts_on,'YYYY-MM-DD')
      WHEN 'monthly' THEN ' · Month '||period||'/'||plan.months||' · '||to_char(plan.starts_on+make_interval(months=>period-1),'YYYY-MM-DD')
      ELSE ' · '||plan.months||' months from '||to_char(plan.starts_on,'YYYY-MM-DD') END;
    SELECT * INTO saved FROM public.veo_orders WHERE request_id=req;
    IF FOUND THEN
        IF (saved.created_by,saved.contact_id,saved.seller_id,saved.currency,saved.total_minor,saved.description)
            IS DISTINCT FROM (p_actor,client,seller,curr,amount,label)
            OR NOT EXISTS(SELECT FROM public.veo_service_terms s WHERE s.order_id=saved.id
              AND (s.root_id,s.period_no,s.billing,s.service_name,s.starts_on,s.months,s.unit_minor)
                IS NOT DISTINCT FROM (coalesce(root,saved.id),period,plan.billing,plan.service_name,plan.starts_on,plan.months,plan.unit_minor))
        THEN RAISE EXCEPTION 'Order request already used with different details' USING ERRCODE='23505'; END IF;
    ELSE
        IF root IS NOT NULL AND EXISTS(SELECT FROM public.veo_service_terms s WHERE s.root_id=root AND s.period_no=period)
        THEN RAISE EXCEPTION 'This month is already billed. Reload the client orders.' USING ERRCODE='23505'; END IF;
        issued:=public.veo_action(p_actor,'order',jsonb_build_object('request_id',req,'contact_id',client,
           'page_id',ctx->>'page_id','seller_id',seller,'description',label,'currency',curr,'total_minor',amount,'deal_mode','new'));
        UPDATE public.veo_orders SET deal_mode='new' WHERE id=(issued->>'id')::uuid AND request_id=req
            AND tenant_id=(ctx->>'tenant_id')::uuid AND contact_id=client AND seller_id=seller RETURNING * INTO STRICT saved;
        INSERT INTO public.veo_service_terms(order_id,root_id,billing,service_name,starts_on,months,unit_minor,period_no)
          VALUES(saved.id,coalesce(root,saved.id),plan.billing,plan.service_name,plan.starts_on,plan.months,plan.unit_minor,period);
    END IF;
    RETURN jsonb_build_object('id',saved.id,'description',saved.description,'total_minor',saved.total_minor,
        'currency',saved.currency,'seller_id',saved.seller_id,'contact_id',saved.contact_id);
END $$;
REVOKE ALL ON FUNCTION public.veo_issue_service_order(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_issue_service_order(uuid,jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
