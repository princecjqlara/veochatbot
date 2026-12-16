BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='12s';
SET LOCAL maintenance_work_mem='4MB';
SET LOCAL max_parallel_maintenance_workers=0;

-- Keep all three original columns. The manifest position is unique, stable
-- and non-null. Exact byte equality is checked against the full stored key
-- even when distinct IDs have the same 32-bit hash.
DO $check$
DECLARE t regclass:='app_private.veo_event_archive_keys'::regclass;
BEGIN
 LOCK TABLE app_private.veo_event_archive_keys IN ACCESS EXCLUSIVE MODE NOWAIT;
 IF NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid=t AND contype='p'
     AND conname='veo_event_archive_keys_pkey' AND pg_get_constraintdef(oid)='PRIMARY KEY (event_key)')
 OR NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid=t AND contype='u'
     AND conname='veo_event_archive_keys_archive_number_ordinal_key'
     AND pg_get_constraintdef(oid)='UNIQUE (archive_number, ordinal)')
 OR EXISTS(SELECT FROM pg_constraint WHERE confrelid=t)
 OR EXISTS(SELECT FROM pg_publication_tables WHERE schemaname='app_private' AND tablename='veo_event_archive_keys')
 OR EXISTS(SELECT FROM pg_class WHERE oid=t AND relreplident<>'d')
 OR (SELECT count(*) FROM pg_attribute WHERE attrelid=t AND attnum>0 AND NOT attisdropped AND attnotnull)<>3
 OR EXISTS(SELECT FROM app_private.veo_event_archive_control WHERE lease_until>clock_timestamp())
 THEN RAISE EXCEPTION 'Unexpected archive key dependency or active worker'; END IF;
END $check$;

ALTER TABLE app_private.veo_event_archive_keys ADD CONSTRAINT veo_archive_exact_event_key
 EXCLUDE USING hash(event_key WITH =);
ALTER TABLE app_private.veo_event_archive_keys DROP CONSTRAINT veo_event_archive_keys_pkey;
ALTER TABLE app_private.veo_event_archive_keys ALTER COLUMN event_key SET NOT NULL;
ALTER TABLE app_private.veo_event_archive_keys ADD PRIMARY KEY(archive_number,ordinal);
ALTER TABLE app_private.veo_event_archive_keys DROP CONSTRAINT veo_event_archive_keys_archive_number_ordinal_key;

INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612150008','Use archive positions for primary identity and exact byte equality for event replay');
COMMIT;
