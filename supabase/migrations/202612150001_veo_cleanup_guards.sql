BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='5s';

-- NULL limits mean unbounded scans in Postgres. Reject them at the RPC boundary.
-- Exclude referenced manifests before the worker attempts any object removal.
CREATE OR REPLACE FUNCTION public.veo_event_archive_cleanup_candidates(
    p_grace interval DEFAULT interval '72 hours', p_limit integer DEFAULT 32
) RETURNS TABLE(id uuid, object_path text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app_private AS $$
BEGIN
    IF p_grace IS NULL OR p_grace NOT BETWEEN interval '24 hours' AND interval '30 days'
        OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 128 THEN
        RAISE EXCEPTION 'Invalid archive cleanup bounds';
    END IF;
    RETURN QUERY
    SELECT m.id,m.object_path FROM app_private.veo_event_archives m
    WHERE m.state='aborted' AND m.created_at < statement_timestamp() - p_grace
      AND NOT EXISTS (SELECT 1 FROM app_private.veo_event_archive_keys k WHERE k.archive_number=m.archive_number)
    ORDER BY m.archive_number LIMIT p_limit;
END $$;

CREATE OR REPLACE FUNCTION public.veo_event_archive_cleanup_finalize(
    p_ids uuid[], p_grace interval DEFAULT interval '72 hours'
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app_private AS $$
DECLARE changed integer;
BEGIN
    IF p_ids IS NULL OR cardinality(p_ids) NOT BETWEEN 1 AND 128
        OR p_grace IS NULL OR p_grace NOT BETWEEN interval '24 hours' AND interval '30 days' THEN
        RAISE EXCEPTION 'Invalid archive cleanup batch';
    END IF;
    DELETE FROM app_private.veo_event_archives m
    WHERE m.id=ANY(p_ids) AND m.state='aborted' AND m.created_at < statement_timestamp() - p_grace
      AND NOT EXISTS (SELECT 1 FROM app_private.veo_event_archive_keys k WHERE k.archive_number=m.archive_number);
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END $$;

-- Only known routine actions are eligible. Unknown actions and active work stay intact.
-- Dry runs use the same bounded selection as execution and never take row locks.
CREATE OR REPLACE FUNCTION public.veo_cleanup_history(
    p_execute boolean DEFAULT false, p_activity_retention interval DEFAULT interval '365 days',
    p_reply_retention interval DEFAULT interval '90 days', p_batch_size integer DEFAULT 500
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app_private AS $$
DECLARE
    activity_ids uuid[];
    reply_ids text[];
    activity_deleted integer := 0;
    reply_deleted integer := 0;
    activity_before timestamptz := statement_timestamp() - p_activity_retention;
    reply_before timestamptz := statement_timestamp() - p_reply_retention;
    routine_actions text[] := ARRAY['bulk_tags_added','bulk_tags_removed','bulk_message_direct','human_agent_manual_reply'];
BEGIN
    IF p_execute IS NULL OR p_activity_retention IS NULL OR p_reply_retention IS NULL
       OR activity_before > statement_timestamp() - interval '180 days'
       OR reply_before > statement_timestamp() - interval '30 days'
       OR p_batch_size IS NULL OR p_batch_size NOT BETWEEN 1 AND 5000 THEN
        RAISE EXCEPTION 'Invalid history cleanup bounds';
    END IF;
    SELECT ARRAY(
        SELECT id FROM public.page_activity_history
        WHERE status IN ('completed','failed','cancelled') AND action_type=ANY(routine_actions)
          AND greatest(created_at,started_at,completed_at) < activity_before
        ORDER BY created_at,id LIMIT p_batch_size
    ) INTO activity_ids;
    SELECT ARRAY(
        SELECT inbound_message_id FROM public.chatbot_reply_events
        WHERE status IN ('sent','failed') AND greatest(created_at,updated_at) < reply_before
        ORDER BY created_at,inbound_message_id LIMIT p_batch_size
    ) INTO reply_ids;

    IF p_execute THEN
        -- Recheck eligibility while locking so a retried job or new update survives.
        WITH eligible AS (
            SELECT id FROM public.page_activity_history
            WHERE id=ANY(activity_ids) AND status IN ('completed','failed','cancelled')
              AND action_type=ANY(routine_actions) AND greatest(created_at,started_at,completed_at) < activity_before
            FOR UPDATE SKIP LOCKED
        )
        DELETE FROM public.page_activity_history h USING eligible e WHERE h.id=e.id;
        GET DIAGNOSTICS activity_deleted = ROW_COUNT;
        WITH eligible AS (
            SELECT inbound_message_id FROM public.chatbot_reply_events
            WHERE inbound_message_id=ANY(reply_ids) AND status IN ('sent','failed')
              AND greatest(created_at,updated_at) < reply_before FOR UPDATE SKIP LOCKED
        )
        DELETE FROM public.chatbot_reply_events r USING eligible e WHERE r.inbound_message_id=e.inbound_message_id;
        GET DIAGNOSTICS reply_deleted = ROW_COUNT;
    END IF;
    RETURN jsonb_build_object('dry_run',NOT p_execute,'activity_candidates',cardinality(activity_ids),
        'reply_candidates',cardinality(reply_ids),'candidate_limit_per_table',p_batch_size,
        'activity_deleted',activity_deleted,'reply_deleted',reply_deleted,
        'browser_transfer_not_used_as_deletion_proof',true);
END $$;

REVOKE ALL ON FUNCTION public.veo_event_archive_cleanup_candidates(interval,integer),
    public.veo_event_archive_cleanup_finalize(uuid[],interval),
    public.veo_cleanup_history(boolean,interval,interval,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_event_archive_cleanup_candidates(interval,integer),
    public.veo_event_archive_cleanup_finalize(uuid[],interval),
    public.veo_cleanup_history(boolean,interval,interval,integer) TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('202612150001','Guard nullable cleanup limits, referenced archives and active history')
ON CONFLICT (version) DO NOTHING;
NOTIFY pgrst,'reload schema';
COMMIT;
