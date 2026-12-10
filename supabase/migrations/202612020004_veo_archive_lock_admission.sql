BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='5s';

-- Brief lock contention must not force an otherwise healthy hourly archive
-- invocation to wait another hour. One SQL wait replaces the immediate try;
-- there is no HTTP retry and all existing resource/eligibility gates remain.
DO $patch$
DECLARE source text;definition text;needle text;replacement text;
BEGIN
 SELECT prosrc INTO source FROM pg_proc WHERE oid='app_private.veo_archive_capacity()'::regprocedure;
 IF strpos(source,'veo_archive_lock_admission_v1')>0 THEN RETURN;END IF;
 needle:=$old$ IF NOT pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0)) THEN
  RAISE EXCEPTION 'Archive maintenance capacity busy' USING ERRCODE='55P03';END IF;$old$;
 IF strpos(source,needle)=0 OR strpos(source,'DECLARE h jsonb;BEGIN')=0 THEN
  RAISE EXCEPTION 'Archive admission changed; preserve it for review';
 END IF;
 replacement:=$new$ -- veo_archive_lock_admission_v1: keep stricter caller deadlines, cap any wait at 250 ms.
 previous_timeout:=current_setting('lock_timeout');
 IF previous_timeout::interval=interval '0' OR previous_timeout::interval>interval '250 milliseconds' THEN
  PERFORM set_config('lock_timeout','250ms',true);
 END IF;
 BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0));
 EXCEPTION WHEN lock_not_available THEN
  PERFORM set_config('lock_timeout',previous_timeout,true);RAISE;
 END;
 PERFORM set_config('lock_timeout',previous_timeout,true);$new$;
 definition:=pg_get_functiondef('app_private.veo_archive_capacity()'::regprocedure);
 definition:=replace(definition,'DECLARE h jsonb;BEGIN','DECLARE h jsonb;previous_timeout text;BEGIN');
 EXECUTE replace(definition,needle,replacement);
END $patch$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('202612020004','Bound archive maintenance lock admission to 250 ms without retries or weaker resource gates')
ON CONFLICT(version) DO NOTHING;
COMMIT;
