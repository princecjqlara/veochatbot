BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='8s';

-- Read the authorized event history once instead of scanning the inbox once
-- per Page. Keep the canonical live scope and the existing report fields.
DO $migration$
DECLARE source text;definition text;replacement text;
BEGIN
 SELECT prosrc INTO source FROM pg_proc WHERE oid='public.veo_collection_status(uuid)'::regprocedure;
 replacement:=$body$DECLARE scope jsonb;result jsonb;BEGIN
 scope:=veo_scope(p_actor);IF scope->>'launch_at' IS NULL THEN RAISE EXCEPTION 'Workspace access required' USING ERRCODE='42501';END IF;
 WITH accessible AS MATERIALIZED(
  SELECT p.id FROM pages p WHERE p.id IN(SELECT value::uuid FROM jsonb_array_elements_text(scope->'page_ids'))
 ), totals AS MATERIALIZED(
  SELECT i.page_id,max(i.received_at) last_event_at,max(i.received_at) FILTER(WHERE i.status='done') last_processed_at,
   count(*) FILTER(WHERE i.status<>'done') pending,count(*) FILTER(WHERE i.status<>'done' AND i.last_error IS NOT NULL) errors,
   min(i.received_at) FILTER(WHERE i.status<>'done') oldest_pending_at
  FROM veo_event_inbox i WHERE i.page_id IN(SELECT id FROM accessible) GROUP BY i.page_id
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object('page_id',p.id,'last_event_at',e.last_event_at,'last_processed_at',e.last_processed_at,
  'pending',coalesce(e.pending,0),'errors',coalesce(e.errors,0),'oldest_pending_at',e.oldest_pending_at,
  'identity_sync_at',s.last_checked_at,'identity_sync_error',s.last_error,
  'coverage','Live Facebook events plus automatic, resumable identity reconciliation. Historical messages and sales are not imported.')),'[]') INTO result
 FROM accessible p LEFT JOIN veo_contact_identity_sync s ON s.page_id=p.id LEFT JOIN totals e ON e.page_id=p.id;
 RETURN result;
END $body$;
 IF regexp_replace(source,'\s','','g')=regexp_replace(replacement,'\s','','g') THEN RETURN;END IF;
 -- Fingerprint of the original 202611130006 report body, whitespace removed.
 IF md5(regexp_replace(source,'\s','','g'))<>'2c3f85f31c74fd960b602d225ae170e6' THEN
  RAISE EXCEPTION 'Unexpected collection report implementation; preserve it for review';
 END IF;
 definition:=pg_get_functiondef('public.veo_collection_status(uuid)'::regprocedure);
 EXECUTE replace(definition,source,replacement);
END $migration$;

INSERT INTO app_private.schema_migrations(version,description)
VALUES('202611250001','Read collection health in one authorized event aggregation without new indexes or business data changes')
ON CONFLICT(version) DO NOTHING;
COMMIT;
