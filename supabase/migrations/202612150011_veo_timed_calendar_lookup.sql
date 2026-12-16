BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='35s';
SET LOCAL maintenance_work_mem='4MB';
SET LOCAL max_parallel_maintenance_workers=0;
-- Page stays in the identity key, access filters, reply predicates and inbound
-- date index. The nonunique client lookup can filter it on the fetched row.
DO $guard$
BEGIN
 LOCK TABLE app_private.veo_calendar_messages_compact IN SHARE MODE NOWAIT;
 IF NOT EXISTS(SELECT FROM pg_index WHERE indrelid='app_private.veo_calendar_messages_compact'::regclass
    AND indexrelid=to_regclass('app_private.veo_calendar_compact_conversation')
    AND indisvalid AND indisready AND indislive AND NOT indisclustered AND NOT indisreplident
    AND pg_get_indexdef(indexrelid)='CREATE INDEX veo_calendar_compact_conversation ON app_private.veo_calendar_messages_compact USING btree (page_id, client_psid, outbound, occurred_at)')
 OR NOT EXISTS(SELECT FROM pg_index WHERE indrelid='app_private.veo_calendar_messages_compact'::regclass
    AND indisprimary AND indisvalid AND indisready AND indislive
    AND pg_get_indexdef(indexrelid) LIKE '% USING btree (page_id, message_id)')
 THEN RAISE EXCEPTION 'Unexpected calendar lookup or identity'; END IF;
END $guard$;

CREATE INDEX veo_calendar_timed_lookup ON app_private.veo_calendar_messages_compact(client_psid,outbound,occurred_at);
DROP INDEX app_private.veo_calendar_compact_conversation;
ALTER INDEX app_private.veo_calendar_timed_lookup RENAME TO veo_calendar_compact_conversation;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612150011','Use timed client lookup for calendar replies with Page predicates preserved');
COMMIT;
