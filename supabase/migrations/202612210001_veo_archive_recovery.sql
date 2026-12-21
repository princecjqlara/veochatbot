BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='6s';

-- Staging records intent only. A crash before the first upload can leave
-- no object to read, and Storage can return a generic HTTP 400 on download.
-- An acquired lease serializes recovery with the normal worker. Never
-- discard a surviving copy or a receipt that has reached the replay index.
CREATE FUNCTION app_private.veo_retire_empty_stage() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.worker_token IS NULL OR OLD.worker_token IS NOT DISTINCT FROM NEW.worker_token
    OR NEW.lease_until IS NULL OR NEW.lease_until<=clock_timestamp()
    OR OLD.lease_until>statement_timestamp() THEN RETURN NEW; END IF;
 UPDATE app_private.veo_event_archives a SET state='aborted'
 WHERE a.state='staged' AND a.created_at<statement_timestamp()-interval '2 hours'
   AND a.committed_at IS NULL AND a.object_version IS NULL AND a.backup_version IS NULL
   AND a.bucket='veo-event-archives'
   AND NOT EXISTS (SELECT FROM storage.objects o WHERE o.name=a.object_path
     AND o.bucket_id IN (a.bucket,'veo-event-archive-backups'))
   AND NOT EXISTS (SELECT FROM app_private.veo_event_archive_keys k WHERE k.archive_number=a.archive_number)
   AND NOT EXISTS (SELECT FROM app_private.veo_history_reports h WHERE h.archive_number=a.archive_number);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_private.veo_retire_empty_stage() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER recover_empty_archive_on_lease
 AFTER UPDATE OF worker_token ON app_private.veo_event_archive_control
 FOR EACH ROW WHEN (NEW.worker_token IS NOT NULL)
 EXECUTE FUNCTION app_private.veo_retire_empty_stage();

-- Keep the normal limit for scheduled work, API callers, and imports.
-- Permit an explicitly supervised maintenance session to archive *out*
-- under pressure with fresh capacity checks and at least 60 MB to spare.
DO $patch$
DECLARE def text; anchor text:='OR pg_database_size(current_database())>=400000000 THEN';
BEGIN
 IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
     WHERE oid='app_private.veo_guard_archive_bytes()'::regprocedure)
     IS DISTINCT FROM 'df9a2ba96709488b6be81c3dc056c7fe'
 THEN RAISE EXCEPTION 'Review the archive budget guard'; END IF;
 def:=pg_get_functiondef('app_private.veo_guard_archive_bytes()'::regprocedure);
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Missing guard'; END IF;
 EXECUTE replace(def,anchor,$replacement$OR pg_database_size(current_database())>=
     (CASE WHEN session_user='postgres'
         AND current_setting('veo.archive_recovery',true)='on'
         AND current_setting('application_name')='veo_supervised_recovery'
         AND public.veo_storage_status() @> '{"metrics_fresh":true,"resource_metrics_fresh":true,"maintenance_healthy":true,"resource_pressure":false}'::jsonb
         AND (public.veo_storage_status()->>'disk_available_bytes')::bigint>850000000
         AND EXISTS (SELECT FROM app_private.veo_event_archive_control
             WHERE singleton AND worker_token IS NOT NULL AND lease_until>clock_timestamp())
         THEN 440000000 ELSE 400000000 END) THEN$replacement$);
END $patch$;
COMMIT;
