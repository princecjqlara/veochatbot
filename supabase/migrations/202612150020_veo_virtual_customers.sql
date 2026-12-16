BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='10s';

-- A null destination means this project's local operational database.
-- Rebalancing changes a bucket, never the hash or the number of buckets.
CREATE TABLE veo_routing.buckets(
    slot smallint PRIMARY KEY CHECK(slot BETWEEN 0 AND 1023),
    owner_id uuid REFERENCES veo_routing.destinations(id),
    generation bigint NOT NULL DEFAULT 1 CHECK(generation>0)
);
INSERT INTO veo_routing.buckets(slot) SELECT generate_series(0,1023);
REVOKE ALL ON veo_routing.buckets FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION veo_routing.slot(tenant uuid,pg uuid,peer text) RETURNS smallint
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
    SELECT (get_byte(h,0)*4 + (get_byte(h,1)>>6))::smallint
    FROM (SELECT sha256(convert_to('veo/v1/'||tenant::text||'/'||pg::text||'/'||peer,'UTF8')) h) d
$$;

CREATE FUNCTION veo_routing.customer(tenant uuid,pg uuid,peer text)
RETURNS TABLE(slot smallint,owner_id uuid,generation bigint,pinned boolean)
LANGUAGE sql STABLE STRICT SET search_path=pg_catalog AS $$
    SELECT b.slot,CASE WHEN l.id IS NOT NULL THEN l.owner_id ELSE b.owner_id END,
           b.generation,l.id IS NOT NULL
    FROM veo_routing.buckets b LEFT JOIN veo_routing.lanes l
      ON l.tenant_id=tenant AND l.page_id=pg AND l.psid=peer
    WHERE b.slot=veo_routing.slot(tenant,pg,peer)
$$;

-- The revision is evaluated from the source rows in one MVCC snapshot. This
-- covers inserts, edits, transfers, refunds, voids and deletions without any
-- trigger or outbound request on a transaction that records a payment.
CREATE FUNCTION veo_routing.financial_revision(client uuid,pg uuid,tenant uuid,stage text)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' SET datestyle='ISO, MDY' AS $$
    SELECT encode(sha256(convert_to(jsonb_build_array('v1',client,pg,tenant,stage,
        (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM public.veo_orders o WHERE o.contact_id=client),
        (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM public.veo_payments p
          JOIN public.veo_orders o ON o.id=p.order_id WHERE o.contact_id=client),
        (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM public.veo_closed_deals d WHERE d.contact_id=client)
    )::text,'UTF8')),'hex')
$$;

-- Private build function. The server obtains a separate, current branch
-- authorization before exposing any part of this bundle to a workspace user.
CREATE FUNCTION veo_routing.financial_body(client uuid,pg uuid,tenant uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM public.contacts c JOIN public.pages p ON c.page_id=p.id
         WHERE c.id=client AND c.page_id=pg AND p.veo_tenant_id=tenant)
       OR EXISTS (SELECT FROM public.veo_orders o WHERE o.contact_id=client
         AND (o.page_id IS DISTINCT FROM pg OR o.tenant_id IS DISTINCT FROM tenant))
       OR EXISTS (SELECT FROM public.veo_payments p JOIN public.veo_orders o ON o.id=p.order_id
         WHERE o.contact_id=client AND p.page_id IS DISTINCT FROM pg)
       OR EXISTS (SELECT FROM public.veo_closed_deals d WHERE d.contact_id=client
         AND (d.page_id IS DISTINCT FROM pg OR d.tenant_id IS DISTINCT FROM tenant))
    THEN RAISE EXCEPTION 'Customer scope mismatch'; END IF;
    RETURN jsonb_build_object(
        'orders',coalesce((SELECT jsonb_agg(to_jsonb(f) ORDER BY f.id)
           FROM public.veo_order_facts f WHERE f.contact_id=client),'[]'::jsonb),
        'payments',coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.occurred_at,p.id)
           FROM public.veo_payments p JOIN public.veo_orders o ON o.id=p.order_id
           WHERE o.contact_id=client),'[]'::jsonb),
        'closed_deals',coalesce((SELECT jsonb_agg(jsonb_build_object('id',d.id,'order_id',d.order_id,
           'amount_minor',d.amount_minor,'currency',d.currency,'occurred_at',d.occurred_at,
           'verified_payment_id',d.verified_payment_id,'seller_id',d.seller_id) ORDER BY d.id)
           FROM public.veo_closed_deals d WHERE d.contact_id=client AND d.voided_at IS NULL),'[]'::jsonb)
    );
END $$;

CREATE FUNCTION public.veo_customer_route(p_actor uuid,p_contact uuid,p_build boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
SET timezone='UTC' SET statement_timeout='5s' AS $$
DECLARE cust record; placement record; revision text; result jsonb;
BEGIN
    SELECT c.id,c.page_id,c.psid,c.pipeline_stage,p.veo_tenant_id tenant INTO cust
    FROM public.contacts c JOIN public.pages p ON p.id=c.page_id
    JOIN public.veo_accounts a ON a.tenant_id=p.veo_tenant_id AND a.user_id=p_actor AND a.active
    WHERE c.id=p_contact AND p.veo_enabled AND public.veo_can_page(p_actor,p.id);
    IF NOT FOUND THEN RAISE EXCEPTION 'Contact access denied' USING ERRCODE='42501'; END IF;
    SELECT * INTO STRICT placement FROM veo_routing.customer(cust.tenant,cust.page_id,cust.psid);
    revision:=veo_routing.financial_revision(cust.id,cust.page_id,cust.tenant,cust.pipeline_stage::text);
    result:=jsonb_build_object('customer',cust.id,'page',cust.page_id,'tenant',cust.tenant,
        'slot',placement.slot,'owner',placement.owner_id,'generation',placement.generation::text,
        'version',revision,'workers',coalesce((SELECT jsonb_agg(id ORDER BY id) FROM public.veo_branch(p_actor) id),'[]'::jsonb));
    IF p_build OR placement.owner_id IS NULL THEN
        result:=result||jsonb_build_object('body',veo_routing.financial_body(cust.id,cust.page_id,cust.tenant)::text);
    END IF;
    RETURN result;
END $$;

REVOKE ALL ON FUNCTION veo_routing.slot(uuid,uuid,text),veo_routing.customer(uuid,uuid,text),
 veo_routing.financial_revision(uuid,uuid,uuid,text),veo_routing.financial_body(uuid,uuid,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.veo_customer_route(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_customer_route(uuid,uuid,boolean) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
