BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='10s';
SET LOCAL maintenance_work_mem='4MB';
SET LOCAL max_parallel_maintenance_workers=0;
-- General chronological reads keep the Page/date index. The exceptional
-- disabled subset has its own lookup. Updating the flag changes membership
-- automatically without rewriting the contact, configuration or bot state.
DO $guard$
BEGIN
 LOCK TABLE public.contacts IN SHARE MODE NOWAIT;
 IF (SELECT count(*) FROM pg_index WHERE indrelid='public.contacts'::regclass
     AND indisvalid AND indisready AND indislive AND NOT indisunique AND NOT indisclustered AND NOT indisreplident
     AND pg_get_indexdef(indexrelid) IN (
      'CREATE INDEX idx_contacts_page_bot_recent ON public.contacts USING btree (page_id, chatbot_enabled, last_interaction_at DESC NULLS LAST)',
      'CREATE INDEX idx_contacts_page_last_interaction ON public.contacts USING btree (page_id, last_interaction_at DESC NULLS LAST)'
     ))<>2 OR NOT EXISTS(SELECT FROM pg_attribute WHERE attrelid='public.contacts'::regclass
       AND attname='chatbot_enabled' AND attnotnull AND atttypid='boolean'::regtype)
 THEN RAISE EXCEPTION 'Unexpected contact filter layout'; END IF;
END $guard$;
CREATE INDEX veo_contacts_bot_disabled_recent ON public.contacts(page_id,last_interaction_at DESC NULLS LAST)
 WHERE NOT chatbot_enabled;
DROP INDEX public.idx_contacts_page_bot_recent;
ALTER INDEX public.veo_contacts_bot_disabled_recent RENAME TO idx_contacts_page_bot_recent;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612150017','Keep a smaller lookup for contacts with chatbot turned off');
COMMIT;
