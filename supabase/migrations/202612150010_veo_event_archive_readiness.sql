BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='8s';

-- Inspect before acquiring a worker lease. Keep future archives readable by
-- requiring every committed batch and the transactional projection hook.
CREATE FUNCTION public.veo_event_archive_readiness() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET jit='off' AS $$
DECLARE used bigint; daily bigint; missing int; bad_size boolean; reason text;
BEGIN
 IF NOT EXISTS(SELECT FROM app_private.veo_event_archive_control WHERE singleton AND enabled AND backup_verified_at IS NOT NULL)
 THEN RETURN jsonb_build_object('ready',false,'reason','disabled'); END IF;
 IF (SELECT count(*) FROM storage.buckets WHERE id IN ('veo-event-archives','veo-event-archive-backups') AND NOT public)<>2
 THEN RETURN jsonb_build_object('ready',false,'reason','storage'); END IF;
 SELECT count(*) INTO missing FROM app_private.veo_event_archives a
   LEFT JOIN app_private.veo_history_reports h USING(archive_number)
   WHERE a.state='committed' AND h.archive_number IS NULL;
 IF missing<>0 OR strpos(pg_get_functiondef('public.veo_event_archive_commit(uuid,uuid,text[],text,text)'::regprocedure),
        'app_private.veo_project_history(m.archive_number,p_lines)')=0
 THEN RETURN jsonb_build_object('ready',false,'reason','reporting'); END IF;
 IF EXISTS(SELECT FROM public.conversation_export_jobs WHERE status IN ('queued','running'))
 THEN RETURN jsonb_build_object('ready',false,'reason','export'); END IF;
 SELECT coalesce(sum(CASE WHEN metadata->>'size' ~ '^[0-9]{1,15}$' THEN (metadata->>'size')::bigint END),0),
   coalesce(bool_or(coalesce(metadata->>'size','') !~ '^[0-9]{1,15}$'),false)
 INTO used,bad_size FROM storage.objects;
 SELECT coalesce(sum(compressed_bytes::bigint)*2,0) INTO daily FROM app_private.veo_event_archives
    WHERE created_at>=statement_timestamp()-interval '24 hours' OR state='staged';
 -- Reserve the worst-case two copies of four 256 KiB objects per run.
 reason:=CASE WHEN bad_size OR used+2097152>650000000 THEN 'storage'
              WHEN daily+2097152>6000000 THEN 'daily_limit'
              ELSE 'ready' END;
 RETURN jsonb_build_object('ready',reason='ready','reason',reason,
    'storage_bytes',used,'recent_pair_bytes',daily);
END $$;
REVOKE ALL ON FUNCTION public.veo_event_archive_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_event_archive_readiness() TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612150010','Verify history coverage and reserve project storage before automatic event archiving');
NOTIFY pgrst,'reload schema';
COMMIT;
