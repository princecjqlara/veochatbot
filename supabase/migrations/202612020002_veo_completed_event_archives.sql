BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';

-- Installation is additive. No event is moved until both rollout gates open.
CREATE TABLE app_private.veo_event_archive_control(
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),enabled boolean NOT NULL DEFAULT false,
 worker_token uuid,lease_until timestamptz,next_run_at timestamptz NOT NULL DEFAULT now(),
 heap_file oid,heap_block bigint NOT NULL DEFAULT 0 CHECK(heap_block>=0),
 archived_rows bigint NOT NULL DEFAULT 0,last_commit_at timestamptz,
 backup_verified_at timestamptz,backup_reference text
);
INSERT INTO app_private.veo_event_archive_control(singleton) VALUES(true);
CREATE TABLE app_private.veo_event_archives(
 archive_number integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,id uuid NOT NULL UNIQUE,
 tenant_id uuid NOT NULL REFERENCES public.veo_tenants(id),page_id uuid NOT NULL REFERENCES public.pages(id),
 bucket text NOT NULL DEFAULT 'veo-event-archives' CHECK(bucket='veo-event-archives'),object_path text NOT NULL UNIQUE,
 state text NOT NULL DEFAULT 'staged' CHECK(state IN('staged','committed','aborted')),
 codec smallint NOT NULL DEFAULT 1 CHECK(codec=1),row_count smallint NOT NULL CHECK(row_count BETWEEN 1 AND 250),
 raw_bytes integer NOT NULL CHECK(raw_bytes BETWEEN 1 AND 262144),compressed_bytes integer NOT NULL CHECK(compressed_bytes BETWEEN 1 AND 262144),
 raw_sha256 text NOT NULL CHECK(raw_sha256~'^[a-f0-9]{64}$'),compressed_sha256 text NOT NULL CHECK(compressed_sha256~'^[a-f0-9]{64}$'),
 first_at timestamptz NOT NULL,last_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),committed_at timestamptz,
 object_version text,backup_version text,CHECK(first_at<=last_at)
);
CREATE INDEX ON app_private.veo_event_archives(tenant_id,page_id,archive_number) WHERE state='committed';
CREATE INDEX ON app_private.veo_event_archives(archive_number) WHERE state='staged';
CREATE TABLE app_private.veo_event_archive_keys(
 event_key bytea PRIMARY KEY,archive_number integer NOT NULL REFERENCES app_private.veo_event_archives(archive_number),
 ordinal smallint NOT NULL CHECK(ordinal BETWEEN 0 AND 249),UNIQUE(archive_number,ordinal)
);
CREATE TABLE app_private.veo_event_archive_pages(
 page_id uuid PRIMARY KEY REFERENCES public.pages(id),last_received_at timestamptz NOT NULL,
 last_occurred_at timestamptz NOT NULL,archived_rows bigint NOT NULL
);
REVOKE ALL ON app_private.veo_event_archive_control,app_private.veo_event_archives,
 app_private.veo_event_archive_keys,app_private.veo_event_archive_pages FROM PUBLIC,anon,authenticated;

-- Restrictive policies also constrain any pre-existing broad client policies.
DO $$ BEGIN
 IF to_regclass('storage.objects') IS NOT NULL THEN
  CREATE POLICY veo_event_archive_private ON storage.objects AS RESTRICTIVE FOR ALL TO anon,authenticated
   USING(bucket_id NOT IN('veo-event-archives','veo-event-archive-backups'))
   WITH CHECK(bucket_id NOT IN('veo-event-archives','veo-event-archive-backups'));
 END IF;
 IF to_regclass('storage.buckets') IS NOT NULL THEN
  CREATE POLICY veo_event_archive_private ON storage.buckets AS RESTRICTIVE FOR ALL TO anon,authenticated
   USING(id NOT IN('veo-event-archives','veo-event-archive-backups'))
   WITH CHECK(id NOT IN('veo-event-archives','veo-event-archive-backups'));
 END IF;
END $$;

-- Same injective codec as the application. Preserve unknown formats verbatim.
CREATE FUNCTION app_private.veo_archive_key(p_key text) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
DECLARE m text[];n numeric;b bytea;kind text;channel text;tail text;canonical text;
BEGIN
 IF p_key='' THEN RAISE EXCEPTION 'Empty archive identity';END IF;
 m:=regexp_match(p_key,'^(0|[1-9][0-9]{0,19}):(messaging|standby|changes):(.+)$');
 IF m IS NOT NULL AND m[1]||':'||m[2]||':'||m[3]=p_key THEN
  n:=m[1]::numeric;
  IF n<=18446744073709551615 THEN
   channel:=CASE m[2] WHEN 'messaging' THEN '00' WHEN 'standby' THEN '01' ELSE '02' END;tail:=m[3];
   IF tail~'^m_[A-Za-z0-9_-]+$' THEN
    BEGIN
     b:=decode(translate(substr(tail,3),'-_','+/')||repeat('=',(4-length(substr(tail,3))%4)%4),'base64');
     canonical:=rtrim(replace(translate(encode(b,'base64'),'+/','-_'),E'\n',''),'=');
     IF 'm_'||canonical=tail THEN kind:='01';END IF;
    EXCEPTION WHEN invalid_parameter_value OR invalid_text_representation THEN b:=NULL;
    END;
   ELSIF tail~'^[a-f0-9]{64}$' THEN b:=decode(tail,'hex');kind:='02';END IF;
   IF kind IS NOT NULL THEN
    RETURN decode(kind,'hex')||int8send((CASE WHEN n>=9223372036854775808 THEN n-18446744073709551616 ELSE n END)::bigint)||decode(channel,'hex')||b;
   END IF;
  END IF;
 END IF;
 RETURN decode('00','hex')||convert_to(p_key,'UTF8');
END $$;

-- The trigger covers every writer, including direct service-role inserts.
-- The archiver takes these same per-key locks before locking source tuples.
CREATE FUNCTION app_private.veo_archive_replay_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='UPDATE' AND NEW.event_key IS NOT DISTINCT FROM OLD.event_key THEN RETURN NEW;END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('veo-event-identity:'||NEW.event_key,0));
 IF EXISTS(SELECT 1 FROM app_private.veo_event_archive_keys k WHERE k.event_key=app_private.veo_archive_key(NEW.event_key)) THEN
  IF TG_OP='INSERT' THEN RETURN NULL;END IF;
  RAISE EXCEPTION 'Archived event identity is immutable';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER veo_archive_replay_guard BEFORE INSERT OR UPDATE OF event_key ON public.veo_event_inbox
 FOR EACH ROW EXECUTE FUNCTION app_private.veo_archive_replay_guard();

-- OFFSET-based exports retain a stable inbox for their complete lifetime.
-- Serialize export creation with the short retirement transaction, not uploads.
CREATE FUNCTION app_private.veo_archive_export_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('veo-event-archive-export-guard',0));RETURN NEW;
END $$;
CREATE TRIGGER veo_archive_export_guard BEFORE INSERT ON public.conversation_export_jobs
 FOR EACH ROW EXECUTE FUNCTION app_private.veo_archive_export_guard();

CREATE FUNCTION app_private.veo_archive_capacity() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE h jsonb;BEGIN
 h:=public.veo_storage_status();
 IF (h->>'metrics_fresh')::boolean IS DISTINCT FROM true OR (h->>'resource_metrics_fresh')::boolean IS DISTINCT FROM true
  OR (h->>'resource_pressure')::boolean IS DISTINCT FROM false
  OR coalesce((h->'resources'->>'memory_available_bytes')::bigint,0)<100663296
  OR coalesce((h->>'disk_available_bytes')::bigint,0)<570425344
  OR coalesce((h->'resources'->>'load_5m')::numeric,100000)>coalesce((h->'resources'->>'cpu_count')::numeric,0)*1.25
  OR coalesce((h->'resources'->>'load_1m')::numeric,100000)>coalesce((h->'resources'->>'cpu_count')::numeric,0)
  THEN RAISE EXCEPTION 'Archive deferred for database capacity' USING ERRCODE='55P03';END IF;
 IF NOT pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0)) THEN
  RAISE EXCEPTION 'Archive maintenance capacity busy' USING ERRCODE='55P03';END IF;
END $$;

CREATE FUNCTION app_private.veo_archive_worker(p_token uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM app_private.veo_event_archive_control WHERE singleton AND enabled
  AND worker_token=p_token AND lease_until>clock_timestamp() AND backup_verified_at IS NOT NULL) THEN
  RAISE EXCEPTION 'Archive worker lease expired or disabled' USING ERRCODE='55P03';END IF;
END $$;

CREATE FUNCTION public.veo_event_archive_begin(p_manual boolean DEFAULT false) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c app_private.veo_event_archive_control;token uuid;BEGIN
 SELECT * INTO c FROM app_private.veo_event_archive_control WHERE singleton FOR UPDATE NOWAIT;
 IF NOT c.enabled OR c.backup_verified_at IS NULL OR c.lease_until>clock_timestamp()
  OR(NOT p_manual AND c.next_run_at>clock_timestamp()) THEN RETURN NULL;END IF;
 PERFORM app_private.veo_archive_capacity();token:=gen_random_uuid();
 UPDATE app_private.veo_event_archive_control SET worker_token=token,lease_until=clock_timestamp()+interval '2 minutes',
  next_run_at=CASE WHEN p_manual THEN next_run_at ELSE clock_timestamp()+interval '1 hour' END WHERE singleton;
 RETURN token;
END $$;

CREATE FUNCTION public.veo_event_archive_next(p_token uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET timezone='UTC' SET datestyle='ISO,YMD' AS $$
DECLARE c app_private.veo_event_archive_control;m app_private.veo_event_archives;block_end bigint;blocks bigint;file oid;items jsonb;pass integer;
BEGIN
 PERFORM app_private.veo_archive_worker(p_token);PERFORM app_private.veo_archive_capacity();
 SELECT * INTO m FROM app_private.veo_event_archives WHERE state='staged' ORDER BY archive_number LIMIT 1;
 IF FOUND THEN RETURN jsonb_build_object('kind','staged','manifest',to_jsonb(m));END IF;
 SELECT * INTO c FROM app_private.veo_event_archive_control WHERE singleton FOR UPDATE;
 SELECT relfilenode,ceil(pg_relation_size(oid)::numeric/8192)::bigint INTO file,blocks FROM pg_class WHERE oid='public.veo_event_inbox'::regclass;
 IF c.heap_file IS DISTINCT FROM file OR c.heap_block>=blocks THEN c.heap_block:=0;END IF;
 FOR pass IN 1..4 LOOP
  block_end:=least(c.heap_block+64,blocks);
  SELECT jsonb_agg(to_jsonb(s)) INTO items FROM(
   SELECT row_to_json(i)::text record_text,p.veo_tenant_id tenant_id FROM public.veo_event_inbox i
   JOIN public.pages p ON p.id=i.page_id
   WHERE i.ctid>=format('(%s,0)',c.heap_block)::tid AND i.ctid<format('(%s,0)',block_end)::tid
    AND i.status='done' AND i.payload='{}'::jsonb AND i.last_error IS NULL AND i.lease_until IS NULL
    AND i.received_at<clock_timestamp()-interval '7 days' AND p.veo_tenant_id IS NOT NULL
    AND octet_length(i.event_key)<=1800 AND octet_length(row_to_json(i)::text)<8192
    AND NOT EXISTS(SELECT 1 FROM public.conversation_export_jobs j WHERE j.page_id=i.page_id AND j.status<>'completed')
   LIMIT 250
  )s;
  UPDATE app_private.veo_event_archive_control SET heap_file=file,heap_block=c.heap_block WHERE singleton;
  IF items IS NOT NULL THEN RETURN jsonb_build_object('kind','rows','rows',items);END IF;
  c.heap_block:=block_end;
  IF block_end>=blocks THEN
   UPDATE app_private.veo_event_archive_control SET heap_block=0 WHERE singleton;RETURN jsonb_build_object('kind','idle');
  END IF;
 END LOOP;
 UPDATE app_private.veo_event_archive_control SET heap_block=c.heap_block WHERE singleton;
 RETURN jsonb_build_object('kind','scan');
END $$;

CREATE FUNCTION public.veo_event_archive_prepare(p_token uuid,p_id uuid,p_page uuid,p_lines text[],p_compressed_bytes integer,p_compressed_sha256 text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET timezone='UTC' SET datestyle='ISO,YMD' AS $$
DECLARE tenant uuid;line text;r jsonb;body text;m app_private.veo_event_archives;first_at timestamptz;last_at timestamptz;
BEGIN
 PERFORM app_private.veo_archive_worker(p_token);PERFORM app_private.veo_archive_capacity();
 IF cardinality(p_lines) NOT BETWEEN 1 AND 250 OR cardinality(p_lines) IS NULL THEN RAISE EXCEPTION 'Invalid archive row count';END IF;
 SELECT veo_tenant_id INTO tenant FROM pages WHERE id=p_page;
 IF tenant IS NULL THEN RAISE EXCEPTION 'Archive Page unavailable';END IF;
 body:=array_to_string(p_lines,E'\n')||E'\n';
 IF octet_length(body)>262144 THEN RAISE EXCEPTION 'Archive chunk too large';END IF;
 FOR line IN SELECT unnest(p_lines) LOOP
  r:=line::jsonb;
  IF r->>'page_id' IS DISTINCT FROM p_page::text OR r->>'status' IS DISTINCT FROM 'done'
   OR r->'payload' IS DISTINCT FROM '{}'::jsonb OR r->>'last_error' IS NOT NULL OR r->>'lease_until' IS NOT NULL
   OR (r->>'received_at')::timestamptz>=clock_timestamp()-interval '7 days' OR nullif(r->>'event_key','') IS NULL THEN
   RAISE EXCEPTION 'Only retained completed event metadata is eligible';END IF;
  first_at:=least(first_at,(r->>'occurred_at')::timestamptz);last_at:=greatest(last_at,(r->>'occurred_at')::timestamptz);
 END LOOP;
 IF (SELECT count(DISTINCT value::jsonb->>'event_key') FROM unnest(p_lines) value)<>cardinality(p_lines) THEN RAISE EXCEPTION 'Duplicate archive identity';END IF;
 IF EXISTS(SELECT 1 FROM app_private.veo_event_archives WHERE state='staged') THEN RAISE EXCEPTION 'Resume existing staged archive' USING ERRCODE='55P03';END IF;
 INSERT INTO app_private.veo_event_archives(id,tenant_id,page_id,object_path,row_count,raw_bytes,compressed_bytes,raw_sha256,compressed_sha256,first_at,last_at)
 VALUES(p_id,tenant,p_page,tenant::text||'/'||p_page::text||'/'||p_id::text||'.jsonl.gz',cardinality(p_lines),octet_length(body),p_compressed_bytes,
  encode(sha256(convert_to(body,'UTF8')),'hex'),p_compressed_sha256,first_at,last_at) RETURNING * INTO m;
 RETURN to_jsonb(m);
END $$;

CREATE FUNCTION public.veo_event_archive_commit(p_token uuid,p_id uuid,p_lines text[],p_object_version text,p_backup_version text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET timezone='UTC' SET datestyle='ISO,YMD' AS $$
DECLARE m app_private.veo_event_archives;r veo_event_inbox;line text;k text;position integer:=0;body text;received timestamptz;occurred timestamptz;
BEGIN
 PERFORM app_private.veo_archive_worker(p_token);PERFORM app_private.veo_archive_capacity();
 SELECT * INTO m FROM app_private.veo_event_archives WHERE id=p_id FOR UPDATE;
 IF NOT FOUND OR m.state='aborted' THEN RAISE EXCEPTION 'Archive not available';END IF;
 IF m.state='committed' THEN RETURN m.row_count;END IF;
 body:=array_to_string(p_lines,E'\n')||E'\n';
 IF cardinality(p_lines) IS DISTINCT FROM m.row_count::integer OR octet_length(body)<>m.raw_bytes
  OR encode(sha256(convert_to(body,'UTF8')),'hex')<>m.raw_sha256 THEN RAISE EXCEPTION 'Verified archive differs';END IF;
 IF NOT EXISTS(SELECT 1 FROM storage.objects o JOIN storage.buckets b ON b.id=o.bucket_id
  WHERE o.bucket_id=m.bucket AND o.name=m.object_path AND NOT b.public AND o.version=p_object_version
   AND (o.metadata->>'size')::bigint=m.compressed_bytes) THEN RAISE EXCEPTION 'Verified private archive object unavailable';END IF;
 IF NOT EXISTS(SELECT 1 FROM storage.objects o JOIN storage.buckets b ON b.id=o.bucket_id
  WHERE o.bucket_id='veo-event-archive-backups' AND o.name=m.object_path AND NOT b.public AND o.version=p_backup_version
   AND (o.metadata->>'size')::bigint=m.compressed_bytes) THEN RAISE EXCEPTION 'Verified archive backup unavailable';END IF;
 IF NOT EXISTS(SELECT 1 FROM pages WHERE id=m.page_id AND veo_tenant_id=m.tenant_id) THEN RAISE EXCEPTION 'Archive Page tenant changed' USING ERRCODE='PVA01';END IF;
 IF NOT pg_try_advisory_xact_lock(hashtextextended('veo-event-archive-export-guard',0))
  OR EXISTS(SELECT 1 FROM conversation_export_jobs WHERE page_id=m.page_id AND status<>'completed') THEN
  RAISE EXCEPTION 'Archive deferred while an export is unfinished' USING ERRCODE='55P03';END IF;
 -- Fixed key order; never wait for an ingestion transaction while owning tuples.
 FOR k IN SELECT value::jsonb->>'event_key' FROM unnest(p_lines) value ORDER BY 1 LOOP
  IF NOT pg_try_advisory_xact_lock(hashtextextended('veo-event-identity:'||k,0)) THEN
   RAISE EXCEPTION 'Event identity is busy' USING ERRCODE='55P03';END IF;
 END LOOP;
 FOR line IN SELECT unnest(p_lines) LOOP
  SELECT * INTO r FROM veo_event_inbox WHERE event_key=line::jsonb->>'event_key' FOR UPDATE NOWAIT;
  IF NOT FOUND OR row_to_json(r)::text<>line OR r.page_id<>m.page_id OR r.status<>'done' OR r.payload<>'{}'::jsonb
   OR r.last_error IS NOT NULL OR r.lease_until IS NOT NULL OR r.received_at>=clock_timestamp()-interval '7 days' THEN
   RAISE EXCEPTION 'Archive source changed; retain original' USING ERRCODE='PVA01';END IF;
  INSERT INTO app_private.veo_event_archive_keys(event_key,archive_number,ordinal)
   VALUES(app_private.veo_archive_key(r.event_key),m.archive_number,position);
  DELETE FROM veo_event_inbox WHERE event_key=r.event_key;
  position:=position+1;received:=greatest(received,r.received_at);occurred:=greatest(occurred,r.occurred_at);
 END LOOP;
 INSERT INTO app_private.veo_event_archive_pages VALUES(m.page_id,received,occurred,position)
 ON CONFLICT(page_id) DO UPDATE SET last_received_at=greatest(veo_event_archive_pages.last_received_at,EXCLUDED.last_received_at),
  last_occurred_at=greatest(veo_event_archive_pages.last_occurred_at,EXCLUDED.last_occurred_at),archived_rows=veo_event_archive_pages.archived_rows+EXCLUDED.archived_rows;
 UPDATE app_private.veo_event_archives SET state='committed',committed_at=clock_timestamp(),object_version=p_object_version,backup_version=p_backup_version WHERE id=p_id;
 UPDATE app_private.veo_event_archive_control SET archived_rows=archived_rows+position,last_commit_at=clock_timestamp() WHERE singleton;
 RETURN position;
END $$;

CREATE FUNCTION public.veo_event_archive_finish(p_token uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 UPDATE app_private.veo_event_archive_control SET worker_token=NULL,lease_until=NULL WHERE singleton AND worker_token=p_token
$$;
CREATE FUNCTION public.veo_event_archive_versions(p_token uuid,p_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE m app_private.veo_event_archives;result jsonb;BEGIN
 PERFORM app_private.veo_archive_worker(p_token);
 SELECT * INTO m FROM app_private.veo_event_archives WHERE id=p_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'Archive unavailable';END IF;
 SELECT jsonb_object_agg(o.bucket_id,o.version) INTO result FROM storage.objects o JOIN storage.buckets b ON b.id=o.bucket_id
 WHERE o.bucket_id IN('veo-event-archives','veo-event-archive-backups') AND o.name=m.object_path
  AND NOT b.public AND(o.metadata->>'size')::bigint=m.compressed_bytes;
 RETURN result;
END $$;
CREATE FUNCTION public.veo_event_archive_abort(p_token uuid,p_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM app_private.veo_archive_worker(p_token);
 UPDATE app_private.veo_event_archives SET state='aborted' WHERE id=p_id AND state='staged';RETURN FOUND;
END $$;

CREATE FUNCTION public.veo_event_archive_record(p_actor uuid,p_page uuid,p_key text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE result jsonb;BEGIN
 IF NOT EXISTS(SELECT 1 FROM veo_accounts a JOIN pages p ON p.veo_tenant_id=a.tenant_id
  WHERE a.user_id=p_actor AND a.active AND a.role='owner' AND p.id=p_page AND veo_can_page(p_actor,p_page)) THEN
  RAISE EXCEPTION 'Archive owner access required' USING ERRCODE='42501';END IF;
 SELECT jsonb_build_object('manifest',to_jsonb(m),'ordinal',k.ordinal) INTO result FROM app_private.veo_event_archive_keys k
 JOIN app_private.veo_event_archives m ON m.archive_number=k.archive_number
 JOIN pages p ON p.id=m.page_id AND p.veo_tenant_id=m.tenant_id
 WHERE k.event_key=app_private.veo_archive_key(p_key) AND m.page_id=p_page AND m.state='committed';
 RETURN result;
END $$;

-- Preserve historical high-water marks after compacting completed rows.
DO $patch$
DECLARE src text;definition text;BEGIN
 SELECT prosrc INTO src FROM pg_proc WHERE oid='public.veo_collection_status(uuid)'::regprocedure;
 IF strpos(src,'''last_event_at'',e.last_event_at,''last_processed_at'',e.last_processed_at')=0
  OR strpos(src,'LEFT JOIN totals e ON e.page_id=p.id;')=0 THEN RAISE EXCEPTION 'Unexpected collection reader; preserve it for review';END IF;
 definition:=pg_get_functiondef('public.veo_collection_status(uuid)'::regprocedure);
 definition:=replace(definition,'''last_event_at'',e.last_event_at,''last_processed_at'',e.last_processed_at',
  '''last_event_at'',greatest(e.last_event_at,a.last_received_at),''last_processed_at'',greatest(e.last_processed_at,a.last_received_at)');
 EXECUTE replace(definition,'LEFT JOIN totals e ON e.page_id=p.id;',
  'LEFT JOIN totals e ON e.page_id=p.id LEFT JOIN app_private.veo_event_archive_pages a ON a.page_id=p.id;');
 SELECT prosrc INTO src FROM pg_proc WHERE oid='public.veo_dashboard(uuid,date)'::regprocedure;
 definition:=pg_get_functiondef('public.veo_dashboard(uuid,date)'::regprocedure);
 IF strpos(src,'(SELECT max(occurred_at) FROM veo_event_inbox WHERE page_id=p.id)')>0 THEN
  EXECUTE replace(definition,'(SELECT max(occurred_at) FROM veo_event_inbox WHERE page_id=p.id)',
   'greatest((SELECT max(occurred_at) FROM veo_event_inbox WHERE page_id=p.id),(SELECT last_occurred_at FROM app_private.veo_event_archive_pages WHERE page_id=p.id))');
 ELSIF strpos(src,'veo_event_inbox')>0 THEN RAISE EXCEPTION 'Unexpected dashboard reader; preserve it for review';END IF;
END $patch$;

REVOKE ALL ON FUNCTION app_private.veo_archive_key(text),app_private.veo_archive_replay_guard(),
 app_private.veo_archive_export_guard(),app_private.veo_archive_capacity(),app_private.veo_archive_worker(uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.veo_event_archive_begin(boolean),public.veo_event_archive_next(uuid),
 public.veo_event_archive_prepare(uuid,uuid,uuid,text[],integer,text),public.veo_event_archive_commit(uuid,uuid,text[],text,text),
 public.veo_event_archive_finish(uuid),public.veo_event_archive_versions(uuid,uuid),public.veo_event_archive_abort(uuid,uuid),public.veo_event_archive_record(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_event_archive_begin(boolean),public.veo_event_archive_next(uuid),
 public.veo_event_archive_prepare(uuid,uuid,uuid,text[],integer,text),public.veo_event_archive_commit(uuid,uuid,text[],text,text),
 public.veo_event_archive_finish(uuid),public.veo_event_archive_versions(uuid,uuid),public.veo_event_archive_abort(uuid,uuid),public.veo_event_archive_record(uuid,uuid,text) TO service_role;
INSERT INTO app_private.schema_migrations(version,description) VALUES('202612020002','Disabled-by-default lossless completed-event archives, compact replay identities and bounded maintenance');
NOTIFY pgrst,'reload schema';
COMMIT;
