BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='5s';

-- Conservative, opt-in cleanup for append-only application history. Browser
-- delivery is not used as deletion proof: only terminal rows past retention
-- and non-security activity are eligible. Dry-run is the default.
CREATE OR REPLACE FUNCTION public.veo_cleanup_history(
    p_execute boolean DEFAULT false,
    p_activity_retention interval DEFAULT interval '365 days',
    p_reply_retention interval DEFAULT interval '90 days',
    p_batch_size integer DEFAULT 500
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, app_private
AS $$
DECLARE
    activity_candidates integer := 0;
    reply_candidates integer := 0;
    activity_deleted integer := 0;
    reply_deleted integer := 0;
BEGIN
    IF p_activity_retention < interval '180 days'
       OR p_reply_retention < interval '30 days'
       OR p_batch_size < 1 OR p_batch_size > 5000 THEN
        RAISE EXCEPTION 'Retention bounds are too aggressive or batch is invalid';
    END IF;

    SELECT count(*)::integer INTO activity_candidates
    FROM page_activity_history h
    WHERE h.created_at < clock_timestamp() - p_activity_retention
      AND lower(coalesce(h.action_type, '')) NOT SIMILAR TO
          '%(disconnect|deauthor|revoke|permission|security|archive|cleanup|migration|delete|suspend)%';

    SELECT count(*)::integer INTO reply_candidates
    FROM chatbot_reply_events r
    WHERE r.created_at < clock_timestamp() - p_reply_retention
      AND r.status IN ('sent', 'failed');

    IF p_execute THEN
        WITH candidates AS (
            SELECT ctid FROM page_activity_history h
            WHERE h.created_at < clock_timestamp() - p_activity_retention
              AND lower(coalesce(h.action_type, '')) NOT SIMILAR TO
                  '%(disconnect|deauthor|revoke|permission|security|archive|cleanup|migration|delete|suspend)%'
            ORDER BY h.created_at, h.ctid
            LIMIT p_batch_size
            FOR UPDATE SKIP LOCKED
        )
        DELETE FROM page_activity_history h USING candidates c WHERE h.ctid = c.ctid;
        GET DIAGNOSTICS activity_deleted = ROW_COUNT;

        WITH candidates AS (
            SELECT ctid FROM chatbot_reply_events r
            WHERE r.created_at < clock_timestamp() - p_reply_retention
              AND r.status IN ('sent', 'failed')
            ORDER BY r.created_at, r.inbound_message_id
            LIMIT p_batch_size
            FOR UPDATE SKIP LOCKED
        )
        DELETE FROM chatbot_reply_events r USING candidates c WHERE r.ctid = c.ctid;
        GET DIAGNOSTICS reply_deleted = ROW_COUNT;
    END IF;

    RETURN jsonb_build_object(
        'dry_run', NOT p_execute,
        'activity_candidates', activity_candidates,
        'reply_candidates', reply_candidates,
        'activity_deleted', activity_deleted,
        'reply_deleted', reply_deleted,
        'browser_transfer_not_used_as_deletion_proof', true
    );
END;
$$;

REVOKE ALL ON FUNCTION public.veo_cleanup_history(boolean, interval, interval, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.veo_cleanup_history(boolean, interval, interval, integer) TO service_role;

INSERT INTO app_private.schema_migrations(version, description)
VALUES ('202612110004', 'Opt-in bounded cleanup for non-security activity and terminal chatbot reply history')
ON CONFLICT (version) DO UPDATE SET description = EXCLUDED.description;
COMMIT;
