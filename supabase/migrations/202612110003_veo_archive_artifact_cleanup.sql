BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='5s';

-- Aborted manifests are never source-row deletion proof. They are cleanup
-- candidates only after a long grace period, so an interrupted browser/laptop
-- transfer can safely resume before any artifact is removed.
CREATE OR REPLACE FUNCTION public.veo_event_archive_cleanup_candidates(
    p_grace interval DEFAULT interval '72 hours',
    p_limit integer DEFAULT 32
)
RETURNS TABLE(id uuid, object_path text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app_private
AS $$
BEGIN
    IF p_grace < interval '24 hours' OR p_grace > interval '30 days'
       OR p_limit < 1 OR p_limit > 128 THEN
        RAISE EXCEPTION 'Invalid archive cleanup bounds';
    END IF;
    RETURN QUERY
    SELECT m.id, m.object_path
    FROM app_private.veo_event_archives AS m
    WHERE m.state = 'aborted'
      AND m.created_at < clock_timestamp() - p_grace
    ORDER BY m.archive_number
    LIMIT p_limit;
END;
$$;

-- Finalize only after the caller has confirmed that both private Storage
-- objects are absent. This never touches source inbox rows or committed data.
CREATE OR REPLACE FUNCTION public.veo_event_archive_cleanup_finalize(p_ids uuid[], p_grace interval DEFAULT interval '72 hours')
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app_private
AS $$
DECLARE changed integer;
BEGIN
    IF cardinality(p_ids) IS NULL OR cardinality(p_ids) > 128
       OR p_grace < interval '24 hours' OR p_grace > interval '30 days' THEN
        RAISE EXCEPTION 'Invalid archive cleanup batch';
    END IF;
    DELETE FROM app_private.veo_event_archives
     WHERE id = ANY(p_ids) AND state = 'aborted'
       AND created_at < clock_timestamp() - p_grace
       AND NOT EXISTS (SELECT 1 FROM app_private.veo_event_archive_keys k
                       WHERE k.archive_number = veo_event_archives.archive_number);
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END;
$$;

REVOKE ALL ON FUNCTION public.veo_event_archive_cleanup_candidates(interval, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.veo_event_archive_cleanup_finalize(uuid[], interval) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.veo_event_archive_cleanup_candidates(interval, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.veo_event_archive_cleanup_finalize(uuid[], interval) TO service_role;

INSERT INTO app_private.schema_migrations(version, description)
VALUES ('202612110003', 'Bounded grace-period cleanup candidates for aborted verified event archives')
ON CONFLICT (version) DO UPDATE SET description = EXCLUDED.description;
COMMIT;
