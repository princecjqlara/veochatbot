-- Run in a disposable transaction as the database owner after migration 202612210001.
-- Clone just the trigger body against temporary tables. No customer rows are read.
BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='500ms';
CREATE TEMP TABLE veo_event_archives(
  archive_number int PRIMARY KEY,state text,created_at timestamptz,committed_at timestamptz,
  bucket text,object_path text,object_version text,backup_version text
) ON COMMIT DROP;
CREATE TEMP TABLE objects(bucket_id text,name text) ON COMMIT DROP;
CREATE TEMP TABLE veo_event_archive_keys(archive_number int) ON COMMIT DROP;
CREATE TEMP TABLE veo_history_reports(archive_number int) ON COMMIT DROP;
CREATE TEMP TABLE control(worker_token uuid,lease_until timestamptz) ON COMMIT DROP;
DO $test$
DECLARE body text;
BEGIN
 SELECT prosrc INTO STRICT body FROM pg_proc
 WHERE oid='app_private.veo_retire_empty_stage()'::regprocedure;
 body:=replace(replace(body,'app_private.','pg_temp.'),'storage.objects','pg_temp.objects');
 EXECUTE format('CREATE FUNCTION pg_temp.test_recovery() RETURNS trigger LANGUAGE plpgsql AS %L',body);
END $test$;
CREATE TRIGGER acquired AFTER UPDATE OF worker_token ON control
 FOR EACH ROW WHEN (NEW.worker_token IS NOT NULL) EXECUTE FUNCTION pg_temp.test_recovery();
INSERT INTO control VALUES(NULL,NULL);
INSERT INTO veo_event_archives
 SELECT n,CASE WHEN n=10 THEN 'committed' ELSE 'staged' END,
 now()-CASE WHEN n=2 THEN interval '30 minutes' ELSE interval '3 hours' END,
 CASE WHEN n=9 THEN now() END,'veo-event-archives',n::text,
 CASE WHEN n=7 THEN 'original' END, CASE WHEN n=8 THEN 'backup' END
 FROM generate_series(1,10)n;
INSERT INTO objects VALUES ('veo-event-archives','3'),('veo-event-archive-backups','4');
INSERT INTO veo_event_archive_keys VALUES(5);
INSERT INTO veo_history_reports VALUES(6);
DO $test$
BEGIN
 UPDATE control SET worker_token=gen_random_uuid(),lease_until=now()-interval '1 minute';
 UPDATE control SET lease_until=now()+interval '2 minutes';
 UPDATE control SET worker_token=gen_random_uuid(),lease_until=now()+interval '3 minutes';
 IF EXISTS(SELECT FROM veo_event_archives WHERE state='aborted') THEN
   RAISE EXCEPTION 'Cannot recover without a newly acquired free lease';
 END IF;
 UPDATE control SET worker_token=NULL,lease_until=NULL;
 UPDATE control SET worker_token=gen_random_uuid(),lease_until=now()+interval '2 minutes';
 IF (SELECT array_agg(archive_number ORDER BY archive_number) FROM veo_event_archives WHERE state='aborted')
      IS DISTINCT FROM ARRAY[1] OR (SELECT count(*) FROM veo_event_archives)<>10
      OR (SELECT count(*) FROM veo_event_archives WHERE state='staged')<>8 THEN
   RAISE EXCEPTION 'Recovery must affect only the old empty stage';
 END IF;
END $test$;
ROLLBACK;
