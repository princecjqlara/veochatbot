BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='5s';

-- Stop discarding original webhook bodies. Completed events remain in the
-- inbox until the existing two-copy, byte-verified archive transaction moves
-- their complete original row. Oversized/busy/error/recent rows remain intact.
DO $patch$
DECLARE signature text;definition text;needle text;replacement text;
BEGIN
 FOR signature,needle,replacement IN VALUES
  ('public.veo_storage_maintenance()',
   $old$ WITH retired AS(
  SELECT event_key FROM veo_event_inbox WHERE status='done' AND received_at<now()-interval '7 days' AND payload<>'{}'::jsonb
  ORDER BY received_at,event_key LIMIT 500 FOR UPDATE SKIP LOCKED
 ) UPDATE veo_event_inbox i SET payload='{}'::jsonb FROM retired r WHERE i.event_key=r.event_key;
 GET DIAGNOSTICS cleared=ROW_COUNT;$old$,
   $new$ -- veo_lossless_event_retention_v1: only verified archives may retire payloads.
 cleared:=0;$new$),
  ('public.veo_event_archive_next(uuid)',
   $old$AND i.status='done' AND i.payload='{}'::jsonb AND i.last_error IS NULL AND i.lease_until IS NULL$old$,
   $new$AND i.status='done' /* veo_lossless_event_retention_v1 */ AND i.last_error IS NULL AND i.lease_until IS NULL$new$),
  ('public.veo_event_archive_prepare(uuid,uuid,uuid,text[],integer,text)',
   $old$OR r->'payload' IS DISTINCT FROM '{}'::jsonb OR r->>'last_error' IS NOT NULL OR r->>'lease_until' IS NOT NULL$old$,
   $new$/* veo_lossless_event_retention_v1: preserve the complete payload verbatim. */
   OR r->>'last_error' IS NOT NULL OR r->>'lease_until' IS NOT NULL$new$),
  ('public.veo_event_archive_commit(uuid,uuid,text[],text,text)',
   $old$OR r.page_id<>m.page_id OR r.status<>'done' OR r.payload<>'{}'::jsonb$old$,
   $new$OR r.page_id<>m.page_id OR r.status<>'done' /* veo_lossless_event_retention_v1 */$new$)
 LOOP
  definition:=pg_get_functiondef(signature::regprocedure);
  IF strpos(definition,'veo_lossless_event_retention_v1')>0 THEN CONTINUE;END IF;
  IF strpos(definition,needle)=0 OR strpos(substr(definition,strpos(definition,needle)+length(needle)),needle)>0 THEN
   RAISE EXCEPTION 'Unexpected source for %; retain it for review',signature;
  END IF;
  definition:=replace(definition,needle,replacement);
  definition:=replace(definition,'Only retained completed event metadata is eligible','Only completed events older than seven days are eligible');
  EXECUTE definition;
 END LOOP;
END $patch$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('202612030002','Preserve full completed event payloads using existing verified lossless archives instead of clearing them')
ON CONFLICT(version) DO NOTHING;
NOTIFY pgrst,'reload schema';
COMMIT;
