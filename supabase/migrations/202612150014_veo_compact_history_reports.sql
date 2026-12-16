BEGIN;
SET LOCAL lock_timeout='500ms';
-- Only completed, verified projections are packed. The original object
-- pair and the exact, individually indexed replay keys stay unchanged.
ALTER TABLE app_private.veo_history_reports ADD COLUMN report_hash bytea
 CHECK(report_hash IS NULL OR octet_length(report_hash)=32);

CREATE FUNCTION app_private.veo_history_ids(num integer) RETURNS bytea[]
LANGUAGE plpgsql STABLE STRICT SET search_path=pg_catalog AS $$
DECLARE ids bytea[];
BEGIN
 SELECT array_agg(k.event_key ORDER BY k.ordinal) INTO ids
 FROM app_private.veo_event_archive_keys k JOIN app_private.veo_event_archives a USING(archive_number)
 WHERE k.archive_number=num AND a.state='committed'
 GROUP BY a.row_count HAVING count(*)=a.row_count AND min(k.ordinal)=0 AND max(k.ordinal)=a.row_count-1;
 IF ids IS NULL THEN RAISE EXCEPTION 'History key sequence incomplete'; END IF;
 RETURN ids;
END $$;

CREATE FUNCTION app_private.veo_history_mid(k bytea) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
 SELECT CASE WHEN length(k)>10 AND get_byte(k,0)=1 THEN
   'm_'||rtrim(replace(translate(encode(substring(k FROM 11),'base64'),'+/','-_'),E'\n',''),'=') END
$$;

-- Slot numbers are one-based array positions. Keep unknown codecs, explicit
-- keys, secondary messages and noncanonical IDs verbatim.
CREATE FUNCTION app_private.veo_history_pack(num integer,body jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE STRICT SET search_path=pg_catalog AS $$
DECLARE ids bytea[]; packed jsonb;
BEGIN
 IF body='[]' THEN RETURN body; END IF;
 IF EXISTS(SELECT FROM jsonb_array_elements(body) e WHERE e ? 'slot')
 THEN RAISE EXCEPTION 'Unexpected history slot'; END IF;
 ids:=app_private.veo_history_ids(num);
 WITH src AS MATERIALIZED (
   SELECT v,n,CASE WHEN v ? 'prefix' AND left(v#>>'{msgs,0,m}',2)='m_' THEN
     array_position(ids,app_private.veo_archive_key((v->>'prefix')||(v#>>'{msgs,0,m}'))) END AS pos
   FROM jsonb_array_elements(body) WITH ORDINALITY AS elements(v,n)
 )
 SELECT jsonb_agg(CASE WHEN pos IS NOT NULL AND app_private.veo_history_mid(ids[pos])=v#>>'{msgs,0,m}'
    THEN (v#-'{msgs,0,m}')||jsonb_build_object('slot',pos) ELSE v END ORDER BY n)
 INTO packed FROM src;
 RETURN packed;
END $$;

CREATE FUNCTION app_private.veo_history_expand(num integer,body jsonb,proof bytea) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE ids bytea[]; expanded jsonb;
BEGIN
 IF proof IS NULL THEN
   IF EXISTS(SELECT FROM jsonb_array_elements(body) e WHERE e ? 'slot')
   THEN RAISE EXCEPTION 'Missing history proof'; END IF;
   RETURN body;
 END IF;
 ids:=app_private.veo_history_ids(num);
 WITH src AS MATERIALIZED (
   SELECT v,n,ids[(v->>'slot')::integer] k
   FROM jsonb_array_elements(body) WITH ORDINALITY AS elements(v,n)
 ), decoded AS MATERIALIZED (
   SELECT v,n,k,app_private.veo_history_mid(k) mid FROM src
 )
 SELECT jsonb_agg(CASE WHEN NOT v ? 'slot' THEN v
     WHEN mid IS NOT NULL AND NOT (v#>'{msgs,0}') ? 'm'
       AND app_private.veo_archive_key((v->>'prefix')||mid)=k
     THEN jsonb_set(v-'slot','{msgs,0,m}',to_jsonb(mid)) END ORDER BY n)
 INTO expanded FROM decoded;
 IF sha256(convert_to(expanded::text,'UTF8')) IS DISTINCT FROM proof
 THEN RAISE EXCEPTION 'History projection integrity failure'; END IF;
 RETURN expanded;
END $$;

REVOKE ALL ON FUNCTION app_private.veo_history_ids(integer),app_private.veo_history_mid(bytea),
 app_private.veo_history_pack(integer,jsonb),app_private.veo_history_expand(integer,jsonb,bytea)
 FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the original archive SHA, line-by-line and tenant verification.
-- Route both the writer's idempotence check and the readers through expansion.
DO $patch$
DECLARE def text; sig regprocedure; needle text;
BEGIN
 def:=pg_get_functiondef('app_private.veo_project_history(integer,text[])'::regprocedure);
 needle:='INSERT INTO app_private.veo_history_reports VALUES(p_number,sender_hashes,projected)';
 IF strpos(def,needle)=0 OR strpos(def,'h.events=projected')=0 OR strpos(def,'m.raw_sha256')=0
 THEN RAISE EXCEPTION 'Unexpected history writer'; END IF;
 def:=replace(def,needle,$write$INSERT INTO app_private.veo_history_reports(archive_number,senders,events,report_hash)
 SELECT p_number,sender_hashes,packed,
  CASE WHEN packed<>projected THEN sha256(convert_to(projected::text,'UTF8')) END
 FROM (SELECT app_private.veo_history_pack(p_number,projected) AS packed OFFSET 0) encoded$write$);
 EXECUTE replace(def,'h.events=projected','app_private.veo_history_expand(h.archive_number,h.events,h.report_hash)=projected');
 FOREACH sig IN ARRAY ARRAY['app_private.veo_report_history(uuid,timestamptz,timestamptz,timestamptz)'::regprocedure,
    'public.veo_demographic_sources_base(uuid,uuid)'::regprocedure] LOOP
   def:=pg_get_functiondef(sig);
   needle:='jsonb_to_recordset(h.events)';
   IF strpos(def,needle)=0 OR strpos(def,'app_private.veo_history_reports h')=0
   THEN RAISE EXCEPTION 'Unexpected history reader'; END IF;
   EXECUTE replace(def,needle,'jsonb_to_recordset(app_private.veo_history_expand(h.archive_number,h.events,h.report_hash))');
 END LOOP;
END $patch$;

INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612150014','Reuse verified archive message IDs with lossless reporting checks');
COMMIT;
