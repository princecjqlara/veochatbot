BEGIN;
SET LOCAL lock_timeout='500ms';

-- Service-only, no message or customer data. Reads and idempotent retries
-- remain available when new storage cannot be admitted.
CREATE FUNCTION public.veo_history_capacity(p_owner uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('database_bytes',pg_database_size(current_database()),
   'sample_epoch',floor(extract(epoch FROM statement_timestamp()))::bigint)
 FROM veo_messages.identity WHERE id=p_owner
$$;
REVOKE ALL ON FUNCTION public.veo_history_capacity(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_history_capacity(uuid) TO service_role;

-- Block only new, optional storage. A profile is a rebuildable projection.
-- Inbound work for already pinned conversations and existing reads stay independent.
CREATE FUNCTION veo_messages.check_growth() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT pg_try_advisory_xact_lock(hashtextextended('veo-owner-optional-storage',0)) THEN
    RAISE EXCEPTION 'Owner maintenance busy' USING ERRCODE='55P03';
 END IF;
 IF pg_database_size(current_database())>=350000000 THEN
    RAISE EXCEPTION 'Owner growth paused' USING ERRCODE='55P03';
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION veo_messages.check_growth() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER history_admission BEFORE INSERT ON veo_messages.history
 FOR EACH STATEMENT EXECUTE FUNCTION veo_messages.check_growth();
CREATE TRIGGER profile_admission BEFORE INSERT OR UPDATE ON veo_messages.customer_profiles
 FOR EACH STATEMENT EXECUTE FUNCTION veo_messages.check_growth();
CREATE TRIGGER history_size AFTER INSERT ON veo_messages.history
 FOR EACH STATEMENT EXECUTE FUNCTION veo_messages.check_growth();
CREATE TRIGGER profile_size AFTER INSERT OR UPDATE ON veo_messages.customer_profiles
 FOR EACH STATEMENT EXECUTE FUNCTION veo_messages.check_growth();
NOTIFY pgrst,'reload schema';
COMMIT;
