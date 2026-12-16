BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='18s';
SET LOCAL max_parallel_maintenance_workers=0;
SET LOCAL maintenance_work_mem='4MB';

-- The event ID is the last ordering tie-breaker and remains in the SQL.
-- Most conversations have very few pending rows. Check ties in the heap.
DO $guard$
BEGIN
 LOCK TABLE public.veo_event_inbox IN SHARE MODE NOWAIT;
 IF NOT EXISTS(SELECT FROM pg_index WHERE indexrelid=to_regclass('public.veo_events_conversation_pending')
     AND indrelid='public.veo_event_inbox'::regclass AND indisvalid AND indisready AND indislive
     AND NOT indisprimary AND NOT indisunique AND NOT indisreplident AND NOT indisclustered
     AND pg_get_indexdef(indexrelid)=$def$CREATE INDEX veo_events_conversation_pending ON public.veo_event_inbox USING btree (conversation_key, received_at, event_key) WHERE (status <> 'done'::text)$def$)
 OR to_regclass('public.veo_events_waiting_customers') IS NULL
 THEN RAISE EXCEPTION 'Unexpected queue index definition'; END IF;
END $guard$;
CREATE INDEX veo_pending_by_time ON public.veo_event_inbox(received_at)
 WHERE status='queued' OR status='processing';
CREATE INDEX veo_queue_lane_time ON public.veo_event_inbox(conversation_key,received_at) WHERE status<>'done';
DROP INDEX public.veo_events_conversation_pending;
ALTER INDEX public.veo_queue_lane_time RENAME TO veo_events_conversation_pending;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612150009','Reduce pending lane key size and support bounded queue reads by receipt time');
COMMIT;
