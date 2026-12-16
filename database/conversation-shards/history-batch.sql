BEGIN;
SET LOCAL lock_timeout='500ms';
CREATE FUNCTION public.veo_read_sealed_batch(p_owner uuid,p_items jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb;
BEGIN
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 25
   OR NOT EXISTS(SELECT FROM veo_messages.identity WHERE id=p_owner)
 THEN RAISE EXCEPTION 'Invalid history request'; END IF;
 SELECT jsonb_object_agg(r.id,encode(h.sealed,'hex')) INTO result
 FROM jsonb_to_recordset(p_items) r(id text,batch uuid)
 JOIN veo_messages.history h ON h.lookup=decode(r.id,'hex') AND h.batch=r.batch
 WHERE r.id ~ '^[0-9a-f]{64}$';
 IF result IS NULL OR (SELECT count(*) FROM jsonb_object_keys(result))<>jsonb_array_length(p_items)
 THEN RAISE EXCEPTION 'Missing history'; END IF;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.veo_read_sealed_batch(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_read_sealed_batch(uuid,jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
