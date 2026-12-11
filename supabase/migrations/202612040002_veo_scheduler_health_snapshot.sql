BEGIN;
CREATE OR REPLACE FUNCTION public.veo_scheduler_health_snapshot() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
 SELECT jsonb_build_object('phases', public.veo_maintenance_phase_status(), 'work', public.veo_scheduler_work())
$$;
REVOKE ALL ON FUNCTION public.veo_scheduler_health_snapshot() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_scheduler_health_snapshot() TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
