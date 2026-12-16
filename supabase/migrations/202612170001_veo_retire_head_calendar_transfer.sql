BEGIN;
SET LOCAL lock_timeout = '500ms';

-- Old clients must not be able to request batches or retire live calendar
-- rows. Keep the historical function definition for restored-schema checks,
-- and keep archived keys and the replay trigger for late Facebook deliveries.
REVOKE EXECUTE ON FUNCTION public.veo_head_calendar_batch(uuid,uuid,uuid,jsonb)
    FROM PUBLIC, anon, authenticated, service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
