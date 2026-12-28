-- Install with the peer-local ownership guard. Only the server-side script
-- processor can call this RPC. A sending lease must drain before a move.
BEGIN;
CREATE FUNCTION public.veo_peer_studio_change(
    p_peer int,p_generation bigint,p_slot int,p_page uuid,p_contact uuid,p_psid text,
    p_epoch bigint,p_request text,p_phase text,p_stamp timestamptz,p_next jsonb
) RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
    s smallint;
    stamp timestamptz;
BEGIN
    SELECT veo_routing.slot(p.veo_tenant_id,p.id,c.psid) INTO STRICT s
      FROM public.pages p JOIN public.contacts c ON c.page_id=p.id
      WHERE p.id=p_page AND p.veo_enabled AND c.id=p_contact AND c.psid=p_psid
      FOR SHARE OF p,c;
    IF p_slot IS DISTINCT FROM s OR p_request IS NULL OR p_next->>'request' IS DISTINCT FROM p_request
       OR (p_next->>'epoch')::bigint IS DISTINCT FROM p_epoch
       OR NOT coalesce((p_phase='queued' AND p_stamp IS NOT NULL AND p_next->>'phase' IN ('queued','sending'))
           OR (p_phase='sending' AND p_next->>'phase' IN ('queued','input','review','failed')),false)
    THEN RAISE EXCEPTION 'Invalid Studio transition'; END IF;
    PERFORM veo_fence.lock_write(s,p_peer,p_generation);
    UPDATE public.chatbot_contact_states SET studio_review=p_next,updated_at=clock_timestamp(),
        last_bot_reply_at=coalesce((p_next->>'deliveredAt')::timestamptz,last_bot_reply_at)
        WHERE page_id=p_page AND contact_id=p_contact AND status='active'
        AND automation_epoch=p_epoch AND studio_review->>'request'=p_request
        AND studio_review->>'phase'=p_phase AND (p_stamp IS NULL OR updated_at=p_stamp)
        RETURNING updated_at INTO stamp;
    RETURN stamp;
END $$;
REVOKE ALL ON FUNCTION public.veo_peer_studio_change(int,bigint,int,uuid,uuid,text,bigint,text,text,timestamptz,jsonb)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_peer_studio_change(int,bigint,int,uuid,uuid,text,bigint,text,text,timestamptz,jsonb)
    TO service_role;
COMMIT;
