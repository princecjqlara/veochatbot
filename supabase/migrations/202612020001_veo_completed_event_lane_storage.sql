BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='8s';

-- A lane is derived from existing event fields and used only by pending work.
-- Retiring payloads used to expand completed lanes into another copy of the
-- full event key. Preserve that event key, payload and all history fields.
CREATE OR REPLACE FUNCTION app_private.veo_event_conversation_lane() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.status='done' THEN NEW.conversation_key:=NULL;
 ELSE
  NEW.conversation_key:=NEW.page_id::text || ':' || coalesce(nullif(CASE
   WHEN coalesce(NEW.payload#>>'{entry,0,messaging,0,sender,id}',NEW.payload#>>'{entry,0,standby,0,sender,id}')=NEW.payload#>>'{entry,0,id}'
   THEN coalesce(NEW.payload#>>'{entry,0,messaging,0,recipient,id}',NEW.payload#>>'{entry,0,standby,0,recipient,id}')
   ELSE coalesce(NEW.payload#>>'{entry,0,messaging,0,sender,id}',NEW.payload#>>'{entry,0,standby,0,sender,id}') END,''),NEW.event_key);
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_private.veo_event_conversation_lane() FROM PUBLIC,anon,authenticated,service_role;

DO $migration$
DECLARE generated "char";expression text;
BEGIN
 SELECT a.attgenerated,pg_get_expr(ad.adbin,ad.adrelid) INTO generated,expression
 FROM pg_attribute a LEFT JOIN pg_attrdef ad ON ad.adrelid=a.attrelid AND ad.adnum=a.attnum
 WHERE a.attrelid='public.veo_event_inbox'::regclass AND a.attname='conversation_key' AND NOT a.attisdropped;
 IF generated='s' THEN
  IF md5(regexp_replace(expression,'\s','','g'))<>'96fba756a17d5aa8d76a53b0ee804714' THEN
   RAISE EXCEPTION 'Unexpected conversation lane expression; preserve it for review';
  END IF;
  -- Metadata only: no generated-expression replacement or table rewrite.
  ALTER TABLE public.veo_event_inbox ALTER COLUMN conversation_key DROP EXPRESSION;
 ELSIF generated<>'' OR NOT EXISTS(SELECT 1 FROM pg_trigger
  WHERE tgrelid='public.veo_event_inbox'::regclass AND tgname='veo_event_conversation_lane'
   AND tgfoid='app_private.veo_event_conversation_lane()'::regprocedure AND NOT tgisinternal) THEN
  RAISE EXCEPTION 'Unexpected conversation lane storage; preserve it for review';
 END IF;
END $migration$;
DROP TRIGGER IF EXISTS veo_event_conversation_lane ON public.veo_event_inbox;
CREATE TRIGGER veo_event_conversation_lane BEFORE INSERT OR UPDATE ON public.veo_event_inbox
FOR EACH ROW EXECUTE FUNCTION app_private.veo_event_conversation_lane();

INSERT INTO app_private.schema_migrations(version,description)
VALUES('202612020001','Keep canonical routing lanes for pending events; avoid duplicate derived text on completed events without changing messages or deduplication keys')
ON CONFLICT(version) DO NOTHING;
COMMIT;
