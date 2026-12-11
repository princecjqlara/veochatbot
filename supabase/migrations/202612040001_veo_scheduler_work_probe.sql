-- Shared read-only admission hints; never replace durable item claims.
BEGIN;
CREATE OR REPLACE FUNCTION public.veo_scheduler_work() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('version',1,'checked_at',statement_timestamp(),'ready',jsonb_build_object(
  '/api/cron/incentives',EXISTS(SELECT 1 FROM public.veo_incentive_notices WHERE queued_at IS NULL AND next_attempt_at<=statement_timestamp()),
  '/api/cron/workspace-events',EXISTS(SELECT 1 FROM public.veo_event_inbox WHERE status<>'done' AND
    ((status='queued' AND next_attempt_at<=statement_timestamp()) OR (status='processing' AND lease_until<=statement_timestamp()))),
  '/api/cron/receipt-photos',
   EXISTS(SELECT 1 FROM public.veo_submissions WHERE deleted_at IS NULL AND (status='delivered' OR expires_at<=statement_timestamp())) OR
   EXISTS(SELECT 1 FROM public.veo_photo_objects WHERE deleted_at IS NULL AND expires_at<=statement_timestamp()) OR
   EXISTS(SELECT 1 FROM public.veo_deal_review_photos p
    JOIN public.veo_photo_objects o ON o.object_path=p.object_path AND o.deleted_at IS NULL
    JOIN public.veo_deal_reviews r ON r.id=p.review_id AND r.status='approved'
    JOIN public.veo_submissions s ON s.id=r.delivery_submission AND s.status='delivered' AND s.delivered_at IS NOT NULL)
 ));
$$;
REVOKE ALL ON FUNCTION public.veo_scheduler_work() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_scheduler_work() TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
