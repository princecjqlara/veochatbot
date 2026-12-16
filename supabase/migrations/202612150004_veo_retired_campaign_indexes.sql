BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='5s';

-- Only the retired outbound scheduler used these five lookups. Keep all
-- rows, history lookups, contact foreign-key indexes and delivery evidence.
DO $retire$
DECLARE
 target record;
 item oid;
BEGIN
 LOCK TABLE public.campaigns, public.campaign_recipients IN SHARE MODE NOWAIT;
 IF EXISTS (SELECT 1 FROM public.campaigns WHERE status IN ('sending','scheduled')
      OR background_delivery_enabled OR loop_status='active' OR next_attempt_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM public.campaign_recipients WHERE scheduled_at IS NOT NULL OR next_scheduled_at IS NOT NULL)
 THEN RAISE EXCEPTION 'Campaign delivery is still scheduled'; END IF;

 FOR target IN SELECT * FROM (VALUES
  ('idx_campaigns_scheduled_at', 'campaigns USING btree (scheduled_at)'),
  ('idx_campaigns_immediate_sending', $def$campaigns USING btree (next_attempt_at, updated_at, id) WHERE ((status = 'sending'::text) AND (scheduled_at IS NULL) AND background_delivery_enabled AND (NOT COALESCE(is_loop, false)))$def$),
  ('idx_campaigns_loop_active', 'campaigns USING btree (is_loop, loop_status) WHERE (is_loop = true)'),
  ('idx_campaign_recipients_next_scheduled', 'campaign_recipients USING btree (next_scheduled_at, status) WHERE (next_scheduled_at IS NOT NULL)'),
  ('idx_campaign_recipients_scheduled', 'campaign_recipients USING btree (scheduled_at, status) WHERE (scheduled_at IS NOT NULL)')
 ) AS expected(name, definition)
 LOOP
  item := to_regclass('public.' || target.name);
  IF item IS NULL THEN CONTINUE; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=item AND NOT indisprimary
      AND NOT indisunique AND NOT indisreplident AND NOT indisclustered
      AND pg_get_indexdef(indexrelid) = 'CREATE INDEX ' || target.name || ' ON public.' || target.definition)
  THEN RAISE EXCEPTION 'Unexpected campaign index definition for %', target.name; END IF;
  EXECUTE format('DROP INDEX public.%I', target.name);
 END LOOP;
END $retire$;

INSERT INTO app_private.schema_migrations(version,description)
VALUES ('202612150004','Retire bulk delivery scheduling indexes and preserve all history');
COMMIT;
