BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='10s';

-- Installed helpers are inactive until the release runner creates the view and
-- attaches the reverse mirror in the guarded cutover transaction.
CREATE FUNCTION app_private.veo_calendar_compact_reverse() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE previous text:=current_setting('veo.calendar_mirror',true);BEGIN
 IF previous='forward' THEN RETURN NULL;END IF;
 PERFORM set_config('veo.calendar_mirror','reverse',true);
 IF TG_OP='TRUNCATE' THEN
  TRUNCATE app_private.veo_calendar_messages_rollback;
 ELSIF TG_OP='DELETE' THEN
  DELETE FROM app_private.veo_calendar_messages_rollback WHERE page_id=OLD.page_id AND message_id=app_private.veo_calendar_unpack_mid(OLD.message_id);
 ELSE
  IF TG_OP='UPDATE' AND (OLD.page_id,OLD.message_id) IS DISTINCT FROM (NEW.page_id,NEW.message_id) THEN
   DELETE FROM app_private.veo_calendar_messages_rollback WHERE page_id=OLD.page_id AND message_id=app_private.veo_calendar_unpack_mid(OLD.message_id);
  END IF;
  INSERT INTO app_private.veo_calendar_messages_rollback VALUES(NEW.page_id,app_private.veo_calendar_unpack_mid(NEW.message_id),
   app_private.veo_calendar_unpack_psid(NEW.client_psid),CASE WHEN NEW.outbound THEN 'out' ELSE 'in' END,NEW.occurred_at,
   CASE WHEN NEW.manual_source THEN 'outbound' ELSE 'facebook' END)
  ON CONFLICT(page_id,message_id) DO UPDATE SET occurred_at=EXCLUDED.occurred_at,client_psid=EXCLUDED.client_psid,
   direction=EXCLUDED.direction,source=EXCLUDED.source;
 END IF;
 PERFORM set_config('veo.calendar_mirror',coalesce(previous,''),true);RETURN NULL;
EXCEPTION WHEN OTHERS THEN PERFORM set_config('veo.calendar_mirror',coalesce(previous,''),true);RAISE;
END $$;

CREATE FUNCTION app_private.veo_calendar_compact_view_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM pg_advisory_xact_lock_shared(hashtextextended('veo-calendar-format-cutover',0));
 IF TG_OP='DELETE' THEN
  DELETE FROM app_private.veo_calendar_messages_compact WHERE page_id=OLD.page_id AND message_id=app_private.veo_calendar_pack_mid(OLD.message_id);
  RETURN OLD;
 END IF;
 IF NEW.direction NOT IN('in','out') OR NEW.source NOT IN('facebook','outbound') THEN
  RAISE EXCEPTION 'Invalid calendar direction or source' USING ERRCODE='23514';END IF;
 IF TG_OP='UPDATE' THEN
  UPDATE app_private.veo_calendar_messages_compact SET page_id=NEW.page_id,occurred_at=NEW.occurred_at,
   message_id=app_private.veo_calendar_pack_mid(NEW.message_id),client_psid=app_private.veo_calendar_pack_psid(NEW.client_psid),
   outbound=NEW.direction='out',manual_source=NEW.source='outbound'
  WHERE page_id=OLD.page_id AND message_id=app_private.veo_calendar_pack_mid(OLD.message_id);
 ELSE
  INSERT INTO app_private.veo_calendar_messages_compact VALUES(NEW.page_id,NEW.occurred_at,app_private.veo_calendar_pack_mid(NEW.message_id),
   app_private.veo_calendar_pack_psid(NEW.client_psid),NEW.direction='out',NEW.source='outbound');
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_private.veo_calendar_compact_reverse(),app_private.veo_calendar_compact_view_write()
 FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612020007','Inactive calendar compatibility and synchronized rollback helpers for verified format cutover');
COMMIT;
