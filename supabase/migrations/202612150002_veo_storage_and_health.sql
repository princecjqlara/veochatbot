BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='5s';

-- The verified archive scans bounded heap ranges. The obsolete payload clearing
-- path was its own index consumer and has been retired since 202612030002.
DO $retention$
DECLARE item oid:=to_regclass('public.veo_event_retention_due');
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.veo_storage_maintenance()'::regprocedure
     AND strpos(prosrc,'veo_lossless_event_retention_v1')>0) THEN
    RAISE EXCEPTION 'Lossless retention is required';
 END IF;
 IF item IS NOT NULL THEN
    IF NOT EXISTS (
        SELECT 1 FROM pg_index WHERE indexrelid=item
        AND indrelid='public.veo_event_inbox'::regclass AND NOT indisunique
        AND NOT indisreplident AND NOT indisprimary AND NOT indisclustered
        AND indnatts=1 AND pg_get_indexdef(indexrelid,1,false)='received_at'
        AND pg_get_expr(indpred,indrelid)=$predicate$((status = 'done'::text) AND (payload <> '{}'::jsonb))$predicate$
    ) THEN RAISE EXCEPTION 'Unexpected event retention index'; END IF;
    DROP INDEX public.veo_event_retention_due;
 END IF;
END $retention$;

-- One PostgREST request per monitoring tick. A probe failure leaves the
-- checkpoint intact and the client falls back to the individual health reads.
CREATE FUNCTION public.veo_record_scheduler_health(p_metrics jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE health jsonb; snapshot jsonb;
BEGIN
 health:=public.veo_record_storage_metrics(p_metrics);
 BEGIN
   snapshot:=public.veo_scheduler_health_snapshot();
 EXCEPTION WHEN OTHERS THEN
   snapshot:=NULL;
 END;
 RETURN jsonb_build_object('health',health,'snapshot',snapshot);
END $$;
REVOKE ALL ON FUNCTION public.veo_record_scheduler_health(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_record_scheduler_health(jsonb) TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('202612150002','Retire obsolete payload-clearing index and combine scheduler health calls');
NOTIFY pgrst,'reload schema';
COMMIT;
