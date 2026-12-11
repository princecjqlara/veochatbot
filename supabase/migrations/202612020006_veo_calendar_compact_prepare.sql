BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='10s';

-- Additive preparation. The original calendar remains authoritative until a
-- separately verified cutover. No source row is copied or retired here.
CREATE TABLE app_private.veo_calendar_compact_control(
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),enabled boolean NOT NULL DEFAULT false,
 phase text NOT NULL DEFAULT 'copy' CHECK(phase IN('copy','verify_source','verify_target','ready','live','retired')),
 source_oid oid NOT NULL,source_bytes bigint NOT NULL,source_page uuid,source_mid text,
 target_page uuid,target_mid bytea,copied_rows bigint NOT NULL DEFAULT 0,
 verified_source_rows bigint NOT NULL DEFAULT 0,verified_target_rows bigint NOT NULL DEFAULT 0,
 backup_reference text,backup_verified_at timestamptz,backup_rows bigint,
 verified_at timestamptz,cutover_at timestamptz,live_verified_at timestamptz,retired_at timestamptz
);
INSERT INTO app_private.veo_calendar_compact_control(singleton,source_oid,source_bytes)
 SELECT true,'public.veo_calendar_messages'::regclass,pg_total_relation_size('public.veo_calendar_messages');
CREATE TABLE app_private.veo_calendar_compact_functions(
 signature text PRIMARY KEY,definition text NOT NULL,source text NOT NULL,owner_id oid NOT NULL,
 privileges text,configuration text[],security_definer boolean NOT NULL
);
INSERT INTO app_private.veo_calendar_compact_functions
 SELECT oid::regprocedure::text,pg_get_functiondef(oid),prosrc,proowner,proacl::text,proconfig,prosecdef FROM pg_proc
 WHERE oid IN('public.veo_calendar_capture_message(uuid,timestamptz,jsonb)'::regprocedure,
  'public.veo_calendar_outbound_inserted()'::regprocedure,
  'public.veo_calendar_inputs(uuid,date,date,date,uuid)'::regprocedure,
  'public.veo_employee_profile_before_performance(uuid,uuid,date,date,uuid)'::regprocedure);
REVOKE ALL ON app_private.veo_calendar_compact_control,app_private.veo_calendar_compact_functions FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app_private.veo_calendar_pack_mid(value text) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
DECLARE b bytea;canonical text;BEGIN
 IF value~'^m_[A-Za-z0-9_-]+$' THEN
  BEGIN
   b:=decode(translate(substr(value,3),'-_','+/')||repeat('=',(4-length(substr(value,3))%4)%4),'base64');
   canonical:=rtrim(replace(translate(encode(b,'base64'),'+/','-_'),E'\n',''),'=');
   IF 'm_'||canonical=value THEN RETURN decode('01','hex')||b;END IF;
  EXCEPTION WHEN invalid_parameter_value OR invalid_text_representation THEN b:=NULL;END;
 END IF;
 RETURN decode('00','hex')||convert_to(value,'UTF8');
END $$;
CREATE FUNCTION app_private.veo_calendar_unpack_mid(value bytea) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result text;BEGIN
 IF octet_length(value)<1 THEN RAISE EXCEPTION 'Empty calendar identity';END IF;
 IF get_byte(value,0)=0 THEN result:=convert_from(substring(value FROM 2),'UTF8');
 ELSIF get_byte(value,0)=1 AND octet_length(value)>1 THEN
  result:='m_'||rtrim(replace(translate(encode(substring(value FROM 2),'base64'),'+/','-_'),E'\n',''),'=');
 ELSE RAISE EXCEPTION 'Unknown calendar identity tag';END IF;
 IF app_private.veo_calendar_pack_mid(result)<>value THEN RAISE EXCEPTION 'Noncanonical calendar identity';END IF;
 RETURN result;
END $$;
CREATE FUNCTION app_private.veo_calendar_pack_psid(value text) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
DECLARE n numeric;BEGIN
 IF length(value)>=9 AND value~'^(0|[1-9][0-9]{0,19})$' THEN
  n:=value::numeric;
  IF n<=18446744073709551615 THEN
   RETURN decode('01','hex')||int8send((CASE WHEN n>=9223372036854775808 THEN n-18446744073709551616 ELSE n END)::bigint);
  END IF;
 END IF;
 RETURN decode('00','hex')||convert_to(value,'UTF8');
END $$;
CREATE FUNCTION app_private.veo_calendar_unpack_psid(value bytea) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE n numeric;result text;BEGIN
 IF octet_length(value)<1 THEN RAISE EXCEPTION 'Empty calendar client identity';END IF;
 IF get_byte(value,0)=0 THEN result:=convert_from(substring(value FROM 2),'UTF8');
 ELSIF get_byte(value,0)=1 AND octet_length(value)=9 THEN
  n:=(('x'||encode(substring(value FROM 2),'hex'))::bit(64)::bigint)::numeric;
  IF n<0 THEN n:=n+18446744073709551616;END IF;result:=n::text;
 ELSE RAISE EXCEPTION 'Unknown calendar client identity tag';END IF;
 IF app_private.veo_calendar_pack_psid(result)<>value THEN RAISE EXCEPTION 'Noncanonical calendar client identity';END IF;
 RETURN result;
END $$;

CREATE TABLE app_private.veo_calendar_messages_compact(
 page_id uuid NOT NULL REFERENCES public.pages(id),occurred_at timestamptz NOT NULL,
 message_id bytea NOT NULL CHECK(octet_length(message_id)>0),client_psid bytea NOT NULL CHECK(octet_length(client_psid)>0),
 outbound boolean NOT NULL,manual_source boolean NOT NULL,PRIMARY KEY(page_id,message_id)
);
CREATE INDEX veo_calendar_compact_date ON app_private.veo_calendar_messages_compact(page_id,occurred_at);
CREATE INDEX veo_calendar_compact_conversation ON app_private.veo_calendar_messages_compact(page_id,client_psid,outbound,occurred_at);
ALTER TABLE app_private.veo_calendar_messages_compact ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app_private.veo_calendar_messages_compact FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app_private.veo_calendar_compact_mirror() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE previous text:=current_setting('veo.calendar_mirror',true);BEGIN
 IF previous='reverse' THEN RETURN NULL;END IF;
 PERFORM set_config('veo.calendar_mirror','forward',true);
 IF TG_OP='TRUNCATE' THEN
  TRUNCATE app_private.veo_calendar_messages_compact;
 ELSIF TG_OP='DELETE' THEN
  DELETE FROM app_private.veo_calendar_messages_compact WHERE page_id=OLD.page_id AND message_id=app_private.veo_calendar_pack_mid(OLD.message_id);
 ELSE
  IF TG_OP='UPDATE' AND (OLD.page_id,OLD.message_id) IS DISTINCT FROM (NEW.page_id,NEW.message_id) THEN
   DELETE FROM app_private.veo_calendar_messages_compact WHERE page_id=OLD.page_id AND message_id=app_private.veo_calendar_pack_mid(OLD.message_id);
  END IF;
  INSERT INTO app_private.veo_calendar_messages_compact VALUES(NEW.page_id,NEW.occurred_at,
   app_private.veo_calendar_pack_mid(NEW.message_id),app_private.veo_calendar_pack_psid(NEW.client_psid),NEW.direction='out',NEW.source='outbound')
  ON CONFLICT(page_id,message_id) DO UPDATE SET occurred_at=EXCLUDED.occurred_at,client_psid=EXCLUDED.client_psid,
   outbound=EXCLUDED.outbound,manual_source=EXCLUDED.manual_source;
 END IF;
 PERFORM set_config('veo.calendar_mirror',coalesce(previous,''),true);RETURN NULL;
EXCEPTION WHEN OTHERS THEN PERFORM set_config('veo.calendar_mirror',coalesce(previous,''),true);RAISE;
END $$;
CREATE TRIGGER veo_calendar_compact_mirror AFTER INSERT OR UPDATE OR DELETE ON public.veo_calendar_messages
 FOR EACH ROW EXECUTE FUNCTION app_private.veo_calendar_compact_mirror();
CREATE TRIGGER veo_calendar_compact_truncate AFTER TRUNCATE ON public.veo_calendar_messages
 FOR EACH STATEMENT EXECUTE FUNCTION app_private.veo_calendar_compact_mirror();
ALTER TABLE public.veo_calendar_messages ENABLE ALWAYS TRIGGER veo_calendar_compact_mirror;
ALTER TABLE public.veo_calendar_messages ENABLE ALWAYS TRIGGER veo_calendar_compact_truncate;

-- A stable dispatcher acquires the shared cutover gate before choosing storage.
-- A caller already waiting at cutover therefore cannot resume an obsolete UPSERT.
CREATE FUNCTION app_private.veo_calendar_record(p_page uuid,p_mid text,p_psid text,p_outbound boolean,p_at timestamptz,p_manual boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE phase text;BEGIN
 PERFORM pg_advisory_xact_lock_shared(hashtextextended('veo-calendar-format-cutover',0));
 SELECT c.phase INTO phase FROM app_private.veo_calendar_compact_control c WHERE singleton;
 IF phase IN('live','retired') THEN
  INSERT INTO app_private.veo_calendar_messages_compact VALUES(p_page,p_at,app_private.veo_calendar_pack_mid(p_mid),
   app_private.veo_calendar_pack_psid(p_psid),p_outbound,p_manual)
  ON CONFLICT(page_id,message_id) DO UPDATE SET occurred_at=EXCLUDED.occurred_at,manual_source=false
   WHERE veo_calendar_messages_compact.manual_source AND NOT EXCLUDED.manual_source;
 ELSE
  INSERT INTO public.veo_calendar_messages VALUES(p_page,p_mid,p_psid,CASE WHEN p_outbound THEN 'out' ELSE 'in' END,p_at,
   CASE WHEN p_manual THEN 'outbound' ELSE 'facebook' END)
  ON CONFLICT(page_id,message_id) DO UPDATE SET occurred_at=EXCLUDED.occurred_at,source='facebook'
   WHERE veo_calendar_messages.source='outbound' AND EXCLUDED.source='facebook';
 END IF;
END $$;

DO $route$
DECLARE definition text;needle text;replacement text;BEGIN
 definition:=pg_get_functiondef('public.veo_calendar_capture_message(uuid,timestamptz,jsonb)'::regprocedure);
 needle:=$old$ INSERT INTO veo_calendar_messages VALUES(p_page,m#>>'{message,mid}',who,CASE WHEN outbound THEN 'out' ELSE 'in' END,p_at,'facebook')
 ON CONFLICT(page_id,message_id) DO UPDATE SET occurred_at=EXCLUDED.occurred_at,source='facebook' WHERE veo_calendar_messages.source='outbound';$old$;
 IF strpos(definition,needle)=0 THEN RAISE EXCEPTION 'Calendar capture writer changed; preserve it for review';END IF;
 EXECUTE replace(definition,needle,$new$ PERFORM app_private.veo_calendar_record(p_page,m#>>'{message,mid}',who,outbound,p_at,false);$new$);
 definition:=pg_get_functiondef('public.veo_calendar_outbound_inserted()'::regprocedure);
 needle:=$old$ INSERT INTO veo_calendar_messages(page_id,message_id,client_psid,direction,occurred_at,source)
 SELECT NEW.page_id,NEW.message_id,c.psid,'out',NEW.sent_at,'outbound' FROM contacts c JOIN pages p ON p.id=c.page_id AND p.veo_enabled
 WHERE c.id=NEW.contact_id AND c.page_id=NEW.page_id AND nullif(c.psid,'') IS NOT NULL ON CONFLICT DO NOTHING;$old$;
 IF strpos(definition,needle)=0 THEN RAISE EXCEPTION 'Calendar outbound writer changed; preserve it for review';END IF;
 EXECUTE replace(definition,needle,$new$ PERFORM app_private.veo_calendar_record(NEW.page_id,NEW.message_id,c.psid,true,NEW.sent_at,true)
 FROM contacts c JOIN pages p ON p.id=c.page_id AND p.veo_enabled
 WHERE c.id=NEW.contact_id AND c.page_id=NEW.page_id AND nullif(c.psid,'') IS NOT NULL;$new$);
END $route$;

CREATE FUNCTION app_private.veo_calendar_compact_capacity() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE h jsonb;remaining bigint;BEGIN
 PERFORM app_private.veo_archive_capacity();
 SELECT greatest(0,(source_bytes*1.2)::bigint-pg_total_relation_size('app_private.veo_calendar_messages_compact'))
 INTO remaining FROM app_private.veo_calendar_compact_control WHERE singleton;
 h:=public.veo_storage_status();
 IF coalesce((h->>'disk_available_bytes')::bigint,0)<570425344+remaining*3/2+16777216 THEN
  RAISE EXCEPTION 'Calendar copy deferred for migration overlap' USING ERRCODE='55P03';END IF;
END $$;

CREATE FUNCTION app_private.veo_calendar_compact_step() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' SET datestyle='ISO,YMD' SET plan_cache_mode='force_custom_plan' AS $$
DECLARE c app_private.veo_calendar_compact_control;n integer;bad integer;last_page uuid;last_mid text;last_binary bytea;BEGIN
 SELECT * INTO c FROM app_private.veo_calendar_compact_control WHERE singleton FOR UPDATE NOWAIT;
 IF NOT c.enabled THEN RETURN jsonb_build_object('skipped','disabled');END IF;
 IF c.phase NOT IN('copy','verify_source','verify_target') THEN RETURN jsonb_build_object('phase',c.phase,'finished',true);END IF;
 PERFORM app_private.veo_calendar_compact_capacity();
 IF c.phase='copy' THEN
  WITH batch AS MATERIALIZED(
   SELECT * FROM public.veo_calendar_messages WHERE c.source_page IS NULL OR (page_id,message_id)>(c.source_page,c.source_mid)
   ORDER BY page_id,message_id LIMIT 250 FOR SHARE NOWAIT
  ),written AS(
   INSERT INTO app_private.veo_calendar_messages_compact
   SELECT page_id,occurred_at,app_private.veo_calendar_pack_mid(message_id),app_private.veo_calendar_pack_psid(client_psid),direction='out',source='outbound' FROM batch
   ON CONFLICT(page_id,message_id) DO UPDATE SET occurred_at=EXCLUDED.occurred_at,client_psid=EXCLUDED.client_psid,
    outbound=EXCLUDED.outbound,manual_source=EXCLUDED.manual_source RETURNING 1
  ) SELECT (SELECT count(*) FROM written),b.page_id,b.message_id INTO n,last_page,last_mid
   FROM(SELECT page_id,message_id FROM batch ORDER BY page_id DESC,message_id DESC LIMIT 1)b;
  n:=coalesce(n,0);
  IF n=0 THEN
   UPDATE app_private.veo_calendar_compact_control SET phase='verify_source',source_page=NULL,source_mid=NULL WHERE singleton;
  ELSE
   UPDATE app_private.veo_calendar_compact_control SET source_page=last_page,source_mid=last_mid,copied_rows=copied_rows+n WHERE singleton;
  END IF;
 ELSIF c.phase='verify_source' THEN
  WITH batch AS MATERIALIZED(
   SELECT * FROM public.veo_calendar_messages WHERE c.source_page IS NULL OR (page_id,message_id)>(c.source_page,c.source_mid)
   ORDER BY page_id,message_id LIMIT 500
  ),checked AS(
   SELECT s.page_id,s.message_id,t.page_id IS NULL OR
    s.message_id IS DISTINCT FROM app_private.veo_calendar_unpack_mid(t.message_id) OR
    s.client_psid IS DISTINCT FROM app_private.veo_calendar_unpack_psid(t.client_psid) OR
    s.occurred_at IS DISTINCT FROM t.occurred_at OR (s.direction='out') IS DISTINCT FROM t.outbound OR
    (s.source='outbound') IS DISTINCT FROM t.manual_source AS mismatch
   FROM batch s LEFT JOIN app_private.veo_calendar_messages_compact t ON t.page_id=s.page_id AND t.message_id=app_private.veo_calendar_pack_mid(s.message_id)
  ) SELECT count(*)::int,count(*) FILTER(WHERE mismatch)::int,
    (SELECT page_id FROM checked ORDER BY page_id DESC,message_id DESC LIMIT 1),
    (SELECT message_id FROM checked ORDER BY page_id DESC,message_id DESC LIMIT 1)
   INTO n,bad,last_page,last_mid FROM checked;
  IF bad>0 THEN RAISE EXCEPTION 'Calendar source reconciliation differs; original preserved';END IF;
  IF n=0 THEN
   UPDATE app_private.veo_calendar_compact_control SET phase='verify_target',target_page=NULL,target_mid=NULL WHERE singleton;
  ELSE
   UPDATE app_private.veo_calendar_compact_control SET source_page=last_page,source_mid=last_mid,verified_source_rows=verified_source_rows+n WHERE singleton;
  END IF;
 ELSE
  WITH batch AS MATERIALIZED(
   SELECT * FROM app_private.veo_calendar_messages_compact WHERE c.target_page IS NULL OR (page_id,message_id)>(c.target_page,c.target_mid)
   ORDER BY page_id,message_id LIMIT 500
  ),checked AS(
   SELECT t.page_id,t.message_id,s.page_id IS NULL OR
    s.message_id IS DISTINCT FROM app_private.veo_calendar_unpack_mid(t.message_id) OR
    s.client_psid IS DISTINCT FROM app_private.veo_calendar_unpack_psid(t.client_psid) OR
    s.occurred_at IS DISTINCT FROM t.occurred_at OR (s.direction='out') IS DISTINCT FROM t.outbound OR
    (s.source='outbound') IS DISTINCT FROM t.manual_source AS mismatch
   FROM batch t LEFT JOIN public.veo_calendar_messages s ON s.page_id=t.page_id AND s.message_id=app_private.veo_calendar_unpack_mid(t.message_id)
  ) SELECT count(*)::int,count(*) FILTER(WHERE mismatch)::int,
    (SELECT page_id FROM checked ORDER BY page_id DESC,message_id DESC LIMIT 1),
    (SELECT message_id FROM checked ORDER BY page_id DESC,message_id DESC LIMIT 1)
   INTO n,bad,last_page,last_binary FROM checked;
  IF bad>0 THEN RAISE EXCEPTION 'Calendar target reconciliation differs; original preserved';END IF;
  IF n=0 THEN
   UPDATE app_private.veo_calendar_compact_control SET phase='ready',verified_at=clock_timestamp() WHERE singleton;
  ELSE
   UPDATE app_private.veo_calendar_compact_control SET target_page=last_page,target_mid=last_binary,verified_target_rows=verified_target_rows+n WHERE singleton;
  END IF;
 END IF;
 RETURN jsonb_build_object('phase',c.phase,'rows',n);
END $$;

REVOKE ALL ON FUNCTION app_private.veo_calendar_pack_mid(text),app_private.veo_calendar_unpack_mid(bytea),
 app_private.veo_calendar_pack_psid(text),app_private.veo_calendar_unpack_psid(bytea),
 app_private.veo_calendar_compact_mirror(),app_private.veo_calendar_record(uuid,text,text,boolean,timestamptz,boolean),
 app_private.veo_calendar_compact_capacity(),app_private.veo_calendar_compact_step() FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612020006','Disabled staged calendar compaction, exact codecs, synchronized original table and bounded reconciliation');
COMMIT;
