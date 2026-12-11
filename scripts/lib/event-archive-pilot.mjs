export { MAX_CHUNK_BYTES, MAX_CHUNK_ROWS, sha256, encodeEventKey, decodeEventKey, packCompletedEvents, restoreArchive, readAuthorizedArchiveRecord } from '../../src/lib/veo-event-archive-codec.mjs';
export const pilotTableSql = `
    CREATE TEMP TABLE pilot_event_base(LIKE public.veo_event_inbox INCLUDING ALL);
    CREATE TEMP TABLE pilot_manifest(id uuid PRIMARY KEY,archive_number integer GENERATED ALWAYS AS IDENTITY UNIQUE,
      tenant_id uuid NOT NULL,page_id uuid NOT NULL,
      bucket text NOT NULL,object_path text NOT NULL,codec smallint NOT NULL,row_count integer NOT NULL,
      raw_bytes integer NOT NULL,compressed_bytes integer NOT NULL,raw_sha256 bytea NOT NULL,
      first_at timestamptz NOT NULL,last_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(bucket,object_path));
    CREATE INDEX ON pilot_manifest(tenant_id,page_id,first_at);
    CREATE TEMP TABLE pilot_replay_text(event_key text PRIMARY KEY,archive_id uuid NOT NULL REFERENCES pilot_manifest(id),
      ordinal smallint NOT NULL CHECK(ordinal>=0),UNIQUE(archive_id,ordinal));
    CREATE TEMP TABLE pilot_replay_binary(event_key bytea PRIMARY KEY,archive_id uuid NOT NULL REFERENCES pilot_manifest(id),
      ordinal smallint NOT NULL CHECK(ordinal>=0),UNIQUE(archive_id,ordinal));
    CREATE TEMP TABLE pilot_replay_compact(event_key bytea PRIMARY KEY,
      archive_number integer NOT NULL REFERENCES pilot_manifest(archive_number),
      ordinal smallint NOT NULL CHECK(ordinal BETWEEN 0 AND 499),UNIQUE(archive_number,ordinal));
    CREATE TEMP TABLE pilot_object_metadata(LIKE storage.objects INCLUDING ALL);
    CREATE TEMP TABLE pilot_bucket_metadata(LIKE storage.buckets INCLUDING ALL)`;
