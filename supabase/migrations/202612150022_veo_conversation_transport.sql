BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='8s';

-- Named operations only. Clients cannot choose a statement or pass an
-- endpoint. The Page enrollment flag in reserve remains the write gate.
CREATE FUNCTION public.veo_conversation_queue(p_op text,p_args jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog
SET lock_timeout='1s' SET statement_timeout='5s' AS $$
DECLARE result jsonb;
BEGIN
    CASE p_op
      WHEN 'reserve' THEN RETURN veo_routing.reserve(p_args);
      WHEN 'publish' THEN
        IF jsonb_typeof(p_args) IS DISTINCT FROM 'array' OR jsonb_array_length(p_args) NOT BETWEEN 1 AND 50
          THEN RAISE EXCEPTION 'Bad receipt count'; END IF;
        RETURN to_jsonb(veo_routing.publish(p_args));
      WHEN 'claim' THEN RETURN veo_routing.claim((p_args->>'owner')::uuid,(p_args->>'limit')::int);
      WHEN 'validate' THEN
        RETURN to_jsonb(EXISTS(
            SELECT FROM veo_routing.routes r JOIN veo_routing.tickets t USING(seq)
            WHERE r.seq=(p_args->>'seq')::bigint AND r.owner_id=(p_args->>'owner')::uuid
              AND r.fb_page_id=p_args->>'page' AND t.attempts=(p_args->>'attempt')::integer
              AND t.state='leased' AND t.due>now()
              AND t.fingerprint=sha256(convert_to((p_args->'event')::text,'UTF8'))
        ));
      WHEN 'finish' THEN RETURN to_jsonb(veo_routing.finish((p_args->>'seq')::bigint,
          (p_args->>'attempt')::integer,(p_args->>'succeeded')::boolean));
      WHEN 'pending' THEN
        SELECT coalesce(jsonb_agg(route ORDER BY seq),'[]') INTO result
        FROM (SELECT seq,route FROM veo_routing.routes
              WHERE owner_id=(p_args->>'owner')::uuid AND state='pending'
                AND seq>(p_args->>'after')::bigint ORDER BY seq LIMIT 20) pending;
        RETURN result;
      ELSE RAISE EXCEPTION 'Invalid queue operation';
    END CASE;
END $$;
REVOKE ALL ON FUNCTION public.veo_conversation_queue(text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_conversation_queue(text,jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
