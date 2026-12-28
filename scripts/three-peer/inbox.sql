-- Install only in an isolated workspace with the existing normalized webhook,
-- local ingest/claim functions and fence.sql. No dispatch is enabled by this file.
BEGIN;
CREATE TABLE veo_fence.inbox_keys (
    slot smallint NOT NULL,
    event_key text PRIMARY KEY,
    binding bytea NOT NULL
);
REVOKE ALL ON veo_fence.inbox_keys FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION veo_fence.event_slot(payload jsonb, pg uuid, tenant uuid)
RETURNS smallint LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
    SELECT veo_routing.slot(tenant, pg, coalesce(veo_routing.peer(payload),'@page'))
$$;

CREATE FUNCTION public.veo_peer_inbox(p_peer integer,p_op text,p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
    item jsonb;
    ev jsonb;
    body jsonb;
    tag jsonb;
    fb text;
    pg uuid;
    tenant uuid;
    psid text;
    k text;
    bind bytea;
    s smallint;
    gen bigint;
    n integer:=0;
    result jsonb:='[]';
    row_data public.veo_event_inbox%ROWTYPE;
BEGIN
    IF NOT EXISTS (SELECT FROM veo_fence.identity WHERE peer=p_peer) THEN
        RAISE EXCEPTION 'Wrong peer';
    END IF;
    IF p_op IN ('reserve','persist') THEN
        IF jsonb_typeof(p_args) IS DISTINCT FROM 'array' OR jsonb_array_length(p_args) NOT BETWEEN 1 AND 50
        THEN RAISE EXCEPTION 'Invalid batch'; END IF;
        -- Lock receipt keys in global order. The local inbox still captures
        -- each conversation's events in the supplied source order.
        FOR item IN SELECT value FROM jsonb_array_elements(p_args) WITH ORDINALITY a(value,pos)
            ORDER BY CASE WHEN p_op='reserve' THEN value#>>'{event,p_key}' END,pos
        LOOP
            ev:=item->'event';
            body:=ev->'p_payload';
            fb:=ev->>'p_fb_page';
            k:=ev->>'p_key';
            SELECT id,veo_tenant_id INTO STRICT pg,tenant FROM public.pages WHERE fb_page_id=fb;
            psid:=coalesce(veo_routing.peer(body),'@page');
            IF body#>>'{entry,0,id}' IS DISTINCT FROM fb OR fb IS NULL OR k IS NULL
                OR NOT starts_with(k,fb||':') OR tenant IS NULL
                OR item#>>'{subject,page}' IS DISTINCT FROM pg::text
                OR item#>>'{subject,tenant}' IS DISTINCT FROM tenant::text
                OR item#>>'{subject,psid}' IS DISTINCT FROM psid
            THEN RAISE EXCEPTION 'Wrong conversation scope'; END IF;
            IF p_op='reserve' THEN
                s:=veo_routing.slot(tenant,pg,'@receipt/'||k);
                tag:=item->'receipt';
            ELSE
                s:=veo_routing.slot(tenant,pg,psid);
                tag:=item->'subject';
            END IF;
            IF (tag->>'slot')::int IS DISTINCT FROM s OR (tag->>'owner')::int IS DISTINCT FROM p_peer
            THEN RAISE EXCEPTION 'Misdirected request'; END IF;
            PERFORM veo_fence.lock_write(s,p_peer,(tag->>'generation')::bigint);
            IF p_op='reserve' THEN
                bind:=sha256(convert_to(tenant::text||'/'||pg::text||'/'||psid,'UTF8'));
                INSERT INTO veo_fence.inbox_keys(slot,event_key,binding) VALUES(s,k,bind)
                    ON CONFLICT(event_key) DO NOTHING;
                IF NOT FOUND AND NOT EXISTS(SELECT FROM veo_fence.inbox_keys
                    WHERE event_key=k AND slot=s AND binding=bind) THEN
                    RAISE EXCEPTION 'Event identity conflict' USING ERRCODE='23505';
                END IF;
            ELSE
                result:=result||jsonb_build_array(ev);
            END IF;
            n:=n+1;
        END LOOP;
        IF p_op='persist' THEN
            result:=public.veo_ingest_events(result);
            IF (result->>'accepted')::int+(result->>'ignored')::int IS DISTINCT FROM n
            THEN RAISE EXCEPTION 'Partial ingestion'; END IF;
        END IF;
        RETURN to_jsonb(n);
    ELSIF p_op='claim' THEN
        IF p_args IS DISTINCT FROM '1'::jsonb THEN RAISE EXCEPTION 'Unexpected claim bound'; END IF;
        FOR row_data IN SELECT * FROM public.veo_claim_events(1) LOOP
            SELECT fb_page_id,veo_tenant_id INTO STRICT fb,tenant FROM public.pages WHERE id=row_data.page_id;
            s:=veo_fence.event_slot(row_data.payload,row_data.page_id,tenant);
            SELECT generation INTO STRICT gen FROM veo_fence.slots WHERE slot=s;
            PERFORM veo_fence.lock_write(s,p_peer,gen);
            IF row_data.payload#>>'{entry,0,id}' IS DISTINCT FROM fb THEN RAISE EXCEPTION 'Wrong Page'; END IF;
            result:=result||jsonb_build_array(jsonb_build_object('slot',s,'generation',gen,
                'attempt',row_data.attempts,'event',jsonb_build_object(
                    'p_key',row_data.event_key,'p_fb_page',fb,'p_payload',row_data.payload,'p_at',row_data.occurred_at)));
        END LOOP;
        RETURN result;
    ELSIF p_op='finish' THEN
        SELECT * INTO STRICT row_data FROM public.veo_event_inbox
            WHERE event_key=p_args->>'key' AND status='processing' AND lease_until>clock_timestamp()
              AND attempts=(p_args->>'attempt')::int FOR UPDATE;
        SELECT veo_tenant_id INTO STRICT tenant FROM public.pages WHERE id=row_data.page_id;
        s:=veo_fence.event_slot(row_data.payload,row_data.page_id,tenant);
        IF s IS DISTINCT FROM (p_args->>'slot')::int OR jsonb_typeof(p_args->'ok') IS DISTINCT FROM 'boolean'
        THEN RAISE EXCEPTION 'Invalid completion'; END IF;
        PERFORM veo_fence.lock_write(s,p_peer,(p_args->>'generation')::bigint);
        UPDATE public.veo_event_inbox SET
            status=CASE WHEN (p_args->>'ok')::boolean THEN 'done' ELSE 'queued' END,
            last_error=CASE WHEN NOT (p_args->>'ok')::boolean THEN 'Event processing deferred' END,
            lease_until=NULL,next_attempt_at=clock_timestamp()+make_interval(secs=>greatest(
                CASE WHEN (p_args->>'credits')::boolean THEN 600 ELSE 30 END,
                least(21600,30*power(2,least(10,row_data.attempts))))::double precision)
            WHERE event_key=row_data.event_key;
        RETURN 'true'::jsonb;
    END IF;
    RAISE EXCEPTION 'Invalid inbox operation';
END $$;
REVOKE ALL ON FUNCTION veo_fence.event_slot(jsonb,uuid,uuid),public.veo_peer_inbox(integer,text,jsonb)
    FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.veo_peer_inbox(integer,text,jsonb) TO service_role;
COMMIT;
