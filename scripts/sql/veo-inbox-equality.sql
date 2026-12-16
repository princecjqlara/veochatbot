-- Experiment only. Always undo even when executed as a standalone file.
BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='55s';
SET LOCAL maintenance_work_mem='4MB';
SET LOCAL max_parallel_maintenance_workers=0;
SET LOCAL max_parallel_workers_per_gather=0;

-- Equality on the complete, non-null text remains the invariant. Hash
-- collisions require a recheck against the original heap value. No key is
-- rewritten. Neither a truncated ID nor the hash itself defines uniqueness.
DO $check$
DECLARE
 t regclass:='public.veo_event_inbox'::regclass;
BEGIN
 LOCK TABLE public.veo_event_inbox IN ACCESS EXCLUSIVE MODE NOWAIT;
 IF NOT EXISTS (
    SELECT FROM pg_constraint k JOIN pg_index i ON i.indexrelid=k.conindid
    JOIN pg_class c ON c.oid=k.conrelid
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='event_key'
    WHERE k.conrelid=t AND k.contype='p' AND k.conname='veo_event_inbox_pkey'
      AND k.conkey=ARRAY[a.attnum] AND a.atttypid='text'::regtype AND a.attnotnull
      AND c.relreplident='d' AND c.relkind='r' AND NOT c.relispartition
      AND i.indisvalid AND i.indisready AND i.indislive AND NOT i.indisclustered
      AND pg_get_indexdef(k.conindid)='CREATE UNIQUE INDEX veo_event_inbox_pkey ON public.veo_event_inbox USING btree (event_key)'
 ) OR EXISTS(SELECT FROM pg_constraint WHERE confrelid=t)
   OR EXISTS(SELECT FROM pg_publication_tables WHERE schemaname='public' AND tablename='veo_event_inbox')
   OR NOT EXISTS(SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='veo_ingest_event'
      AND strpos(prosrc,'ON CONFLICT DO NOTHING')>0 AND strpos(prosrc,'pg_advisory_xact_lock')>0)
 THEN RAISE EXCEPTION 'Unexpected inbox key dependency'; END IF;
END $check$;

ALTER TABLE public.veo_event_inbox ADD CONSTRAINT veo_event_inbox_exact_key
 EXCLUDE USING hash(event_key WITH =);
ALTER TABLE public.veo_event_inbox DROP CONSTRAINT veo_event_inbox_pkey;
ALTER TABLE public.veo_event_inbox ALTER COLUMN event_key SET NOT NULL;
ROLLBACK;
