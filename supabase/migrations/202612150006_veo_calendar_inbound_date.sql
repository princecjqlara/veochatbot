BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='12s';
SET LOCAL maintenance_work_mem='4MB';
SET LOCAL max_parallel_maintenance_workers=0;

-- The calendar counts incoming messages by day. Responses and staff history
-- continue to use the full (page, client, direction, time) index.
DO $check$
DECLARE
 t regclass := 'app_private.veo_calendar_messages_compact'::regclass;
BEGIN
 LOCK TABLE app_private.veo_calendar_messages_compact IN SHARE MODE NOWAIT;
 IF NOT EXISTS(SELECT FROM pg_index WHERE indrelid=t
    AND indexrelid=to_regclass('app_private.veo_calendar_compact_date')
    AND NOT indisprimary AND NOT indisunique AND NOT indisreplident AND NOT indisclustered
    AND indisvalid AND indisready AND indislive
    AND pg_get_indexdef(indexrelid)='CREATE INDEX veo_calendar_compact_date ON app_private.veo_calendar_messages_compact USING btree (page_id, occurred_at)')
 OR NOT EXISTS(SELECT FROM pg_index WHERE indrelid=t
    AND indexrelid=to_regclass('app_private.veo_calendar_compact_conversation')
    AND indisvalid AND indisready AND indislive
    AND pg_get_indexdef(indexrelid)='CREATE INDEX veo_calendar_compact_conversation ON app_private.veo_calendar_messages_compact USING btree (page_id, client_psid, outbound, occurred_at)')
 THEN RAISE EXCEPTION 'Unexpected calendar index definition'; END IF;
END $check$;

CREATE INDEX veo_calendar_inbound_date ON app_private.veo_calendar_messages_compact(page_id,occurred_at) WHERE NOT outbound;
DROP INDEX app_private.veo_calendar_compact_date;
ALTER INDEX app_private.veo_calendar_inbound_date RENAME TO veo_calendar_compact_date;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES ('202612150006','Restrict calendar date index to incoming messages and retain conversation history');
COMMIT;
