BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='20s';
SET LOCAL maintenance_work_mem='4MB';
SET LOCAL max_parallel_maintenance_workers=0;
-- Preserve the general recent-contact, COALESCE and Page indexes for undated contacts.
DO $check$
BEGIN
 LOCK TABLE public.contacts IN SHARE MODE NOWAIT;
 IF (SELECT count(*) FROM pg_index WHERE indrelid='public.contacts'::regclass AND indisvalid AND indisready AND indislive
     AND NOT indisunique AND NOT indisclustered AND NOT indisreplident AND pg_get_indexdef(indexrelid) IN (
      'CREATE INDEX idx_contacts_calendar_inquiry ON public.contacts USING btree (page_id, first_interaction_at, id) INCLUDE (pipeline_stage)',
      'CREATE INDEX idx_contacts_conversion_activity ON public.contacts USING btree (page_id, last_interaction_at, id)',
      'CREATE INDEX idx_contacts_page_last_interaction ON public.contacts USING btree (page_id, last_interaction_at DESC NULLS LAST)',
      'CREATE INDEX idx_contacts_page_first_interaction ON public.contacts USING btree (page_id, COALESCE(first_interaction_at, created_at))'
     ))<>4 THEN RAISE EXCEPTION 'Contact date indexes differ'; END IF;
END $check$;
CREATE INDEX veo_first_dated ON public.contacts(page_id, first_interaction_at, id)
 INCLUDE (pipeline_stage) WHERE first_interaction_at IS NOT NULL;
CREATE INDEX veo_last_dated ON public.contacts(page_id,last_interaction_at,id)
 WHERE last_interaction_at IS NOT NULL;
DROP INDEX public.idx_contacts_calendar_inquiry,public.idx_contacts_conversion_activity;
ALTER INDEX public.veo_first_dated RENAME TO idx_contacts_calendar_inquiry;
ALTER INDEX public.veo_last_dated RENAME TO idx_contacts_conversion_activity;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612150012','Limit contact reporting date range indexes to dated interactions');
COMMIT;
