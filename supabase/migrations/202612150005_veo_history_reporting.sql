BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';

-- One compressed reporting projection per manifest, including an explicit
-- empty result for a verified archive whose payloads had already been cleared.
CREATE TABLE app_private.veo_history_reports(
 archive_number integer PRIMARY KEY REFERENCES app_private.veo_event_archives(archive_number),
 senders integer[] NOT NULL, events jsonb NOT NULL
);
REVOKE ALL ON app_private.veo_history_reports FROM PUBLIC,anon,authenticated,service_role;

-- A stable, compact prefilter across PostgreSQL upgrades. Always match
-- the original sender again after expanding a candidate archive.
CREATE FUNCTION app_private.veo_sender_hint(sender text) RETURNS integer
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
 SELECT ('x'||left(encode(sha256(convert_to(sender,'UTF8')),'hex'),8))::bit(32)::integer
$$;

CREATE FUNCTION app_private.veo_report_messages(body jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
  's',v#>>'{sender,id}','r',v#>>'{recipient,id}','m',v#>>'{message,mid}',
  't',v#>>'{message,text}','a',CASE WHEN jsonb_typeof(v#>'{message,attachments}')='array'
    THEN jsonb_array_length(v#>'{message,attachments}')>0 END))
  ORDER BY entry_no,msg_no),'[]')
 FROM jsonb_array_elements(body->'entry') WITH ORDINALITY AS entries(e,entry_no)
 CROSS JOIN LATERAL jsonb_array_elements(coalesce(e->'messaging','[]')||coalesce(e->'standby','[]'))
 WITH ORDINALITY AS messages(v,msg_no) WHERE jsonb_typeof(v->'message')='object'
$$;

-- Run only from a supervised verified restore or the existing archive commit.
-- No public backfill RPC. Every byte and replay ordinal must match first.
CREATE FUNCTION app_private.veo_project_history(p_number integer,p_lines text[]) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE m app_private.veo_event_archives; body text; projected jsonb; sender_hashes integer[];
BEGIN
 SELECT * INTO STRICT m FROM app_private.veo_event_archives WHERE archive_number=p_number AND state='committed' FOR UPDATE;
 body:=array_to_string(p_lines,E'\n')||E'\n';
 IF cardinality(p_lines) IS DISTINCT FROM m.row_count::integer OR octet_length(body)<>m.raw_bytes
  OR encode(sha256(convert_to(body,'UTF8')),'hex') IS DISTINCT FROM m.raw_sha256
  OR NOT EXISTS(SELECT FROM public.pages WHERE id=m.page_id AND veo_tenant_id=m.tenant_id)
  OR EXISTS(SELECT FROM unnest(p_lines) WITH ORDINALITY l(line,n)
    LEFT JOIN app_private.veo_event_archive_keys k ON k.archive_number=p_number AND k.ordinal=n-1
    WHERE k.event_key IS DISTINCT FROM app_private.veo_archive_key(line::jsonb->>'event_key')
      OR line::jsonb->>'page_id' IS DISTINCT FROM m.page_id::text OR line::jsonb->>'status' IS DISTINCT FROM 'done')
 THEN RAISE EXCEPTION 'Archive reporting verification failed'; END IF;
 WITH records AS MATERIALIZED (
  SELECT r, r->'payload' AS p,app_private.veo_report_messages(r->'payload') AS msgs
  FROM (SELECT line::jsonb r FROM unnest(p_lines) line) lines
 ), fields AS (
  SELECT r,msgs,right(r->>'event_key',length(msgs#>>'{0,m}'))=msgs#>>'{0,m}' AS ends_with_key,
   coalesce(p#>>'{entry,0,messaging,0,sender,id}',p#>>'{entry,0,standby,0,sender,id}') AS s,
   coalesce(p#>>'{entry,0,messaging,0,message,mid}',p#>>'{entry,0,standby,0,message,mid}',r->>'event_key') AS mid,
   left(coalesce(p#>>'{entry,0,messaging,0,message,text}',p#>>'{entry,0,standby,0,message,text}'),2500) AS txt
  FROM records WHERE msgs<>'[]'
 )
 -- Common case: a webhook key ends with the same message ID, and the
 -- first message is also the demographic source. Store those strings once.
 SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
   'k',CASE WHEN nullif(msgs#>>'{0,m}','') IS NOT NULL AND ends_with_key
      THEN NULL ELSE r->>'event_key' END,
   'prefix',CASE WHEN nullif(msgs#>>'{0,m}','') IS NOT NULL AND ends_with_key
      THEN left(r->>'event_key',-length(msgs#>>'{0,m}')) END,
   'at',r->>'occurred_at','received',r->>'received_at','msgs',msgs,
   'evidence',CASE WHEN txt IS NULL OR s IS NULL THEN NULL
     WHEN s=msgs#>>'{0,s}' AND mid=msgs#>>'{0,m}' AND txt=left(msgs#>>'{0,t}',2500)
     THEN 'true'::jsonb ELSE jsonb_build_object('s',s,'m',mid,'t',txt) END
   )) ORDER BY r->>'event_key'),'[]'),
   coalesce(array_agg(DISTINCT app_private.veo_sender_hint(s) ORDER BY app_private.veo_sender_hint(s)) FILTER(WHERE txt IS NOT NULL AND s IS NOT NULL),'{}')
 INTO projected,sender_hashes FROM fields;
 INSERT INTO app_private.veo_history_reports VALUES(p_number,sender_hashes,projected) ON CONFLICT DO NOTHING;
 IF NOT EXISTS(SELECT FROM app_private.veo_history_reports h WHERE h.archive_number=p_number
   AND h.events=projected AND h.senders IS NOT DISTINCT FROM sender_hashes)
 THEN RAISE EXCEPTION 'Archive reporting projection differs'; END IF;
 RETURN jsonb_array_length(projected);
END $$;

-- Atomically maintain the projection after the original verified commit.
DO $patch$
DECLARE def text; needle text:='RETURN position;';
BEGIN
 def:=pg_get_functiondef('public.veo_event_archive_commit(uuid,uuid,text[],text,text)'::regprocedure);
 IF strpos(def,'veo_lossless_event_retention_v1')=0 OR strpos(def,needle)=0 THEN
  RAISE EXCEPTION 'Unrecognized archive commit'; END IF;
 EXECUTE replace(def,needle,'PERFORM app_private.veo_project_history(m.archive_number,p_lines); RETURN position;');
END $patch$;

CREATE FUNCTION app_private.veo_history_ready(pg uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT NOT EXISTS(SELECT FROM app_private.veo_event_archives a JOIN public.pages p ON p.id=a.page_id
  LEFT JOIN app_private.veo_history_reports h USING(archive_number)
  WHERE a.page_id=pg AND a.state='committed' AND a.tenant_id=p.veo_tenant_id AND h.archive_number IS NULL)
$$;

-- Use the existing leased contact, evidence priority, de-duplication and 24-source limit.
DO $patch$
DECLARE def text; needle text:=' UNION ALL SELECT proof->>''message_id''';
BEGIN
 def:=pg_get_functiondef('public.veo_demographic_sources_base(uuid,uuid)'::regprocedure);
 IF strpos(def,needle)=0 OR strpos(def,'AND veo_can_page(t.owner_id,p.id)')=0 THEN
  RAISE EXCEPTION 'Unrecognized demographic source reader'; END IF;
 def:=replace(def,'AND veo_can_page(t.owner_id,p.id)','AND veo_can_page(t.owner_id,p.id) AND app_private.veo_history_ready(p.id)');
 EXECUTE replace(def,needle,$add$
 UNION ALL SELECT src.msg->>'m',e.at,left(src.msg->>'t',2500),'customer','launch_period_message',0
 FROM job j JOIN pages p ON p.id=j.page_id
 JOIN app_private.veo_event_archives a ON a.page_id=j.page_id AND a.tenant_id=p.veo_tenant_id AND a.state='committed'
 JOIN app_private.veo_history_reports h ON h.archive_number=a.archive_number AND app_private.veo_sender_hint(j.psid)=ANY(h.senders)
 CROSS JOIN LATERAL jsonb_to_recordset(h.events) e(at timestamptz,msgs jsonb,evidence jsonb)
 CROSS JOIN LATERAL (SELECT CASE WHEN e.evidence='true' THEN e.msgs->0 ELSE e.evidence END AS msg) src
 WHERE src.msg->>'s'=j.psid AND src.msg->>'t' IS NOT NULL
$add$||needle);
END $patch$;

CREATE FUNCTION app_private.veo_report_history(pg uuid,cutoff timestamptz,
 lower_at timestamptz DEFAULT '-infinity',upper_at timestamptz DEFAULT 'infinity')
RETURNS TABLE(event_key text,occurred_at timestamptz,msgs jsonb)
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT identity_key.k,e.at,e.msgs FROM app_private.veo_event_archives a
 JOIN public.pages p ON p.id=a.page_id AND p.veo_tenant_id=a.tenant_id
 JOIN app_private.veo_history_reports h USING(archive_number)
 CROSS JOIN LATERAL jsonb_to_recordset(h.events) e(k text,prefix text,at timestamptz,received timestamptz,msgs jsonb)
 CROSS JOIN LATERAL (SELECT coalesce(e.k,e.prefix||(e.msgs#>>'{0,m}')) AS k) identity_key
 WHERE a.page_id=pg AND a.state='committed' AND e.received<=cutoff
 AND a.last_at>=lower_at AND a.first_at<=upper_at AND e.at BETWEEN lower_at AND upper_at
 AND NOT EXISTS(SELECT FROM public.veo_event_inbox i WHERE i.event_key=identity_key.k)
$$;

-- Cursor and scope are taken from the claimed job. Preserve PostgreSQL's
-- microsecond precision. A late webhook belongs in the next export.
CREATE FUNCTION public.veo_export_history(p_job uuid,p_claim uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' SET jit='off' AS $$
DECLARE j public.conversation_export_jobs; fb text; last_time timestamptz; last_key text; allowed text[];
 result jsonb; unique_count integer;
BEGIN
 SELECT * INTO STRICT j FROM public.conversation_export_jobs WHERE id=p_job AND claim_token=p_claim
  AND status='running' AND expires_at>now();
 SELECT p.fb_page_id INTO STRICT fb FROM public.pages p JOIN public.veo_tenants t ON t.id=p.veo_tenant_id
  WHERE p.id=j.page_id AND p.veo_enabled AND j.created_at>=t.launch_at AND public.veo_can_page(j.created_by,p.id);
 IF NOT app_private.veo_history_ready(j.page_id) THEN RAISE EXCEPTION 'Archive reporting backfill required'; END IF;
 IF j.scope='selected' THEN
  SELECT coalesce(array_agg(c.psid),'{}') INTO allowed FROM public.contacts c
   WHERE c.page_id=j.page_id AND c.id IN (SELECT value::uuid FROM jsonb_array_elements_text(j.contact_ids));
 END IF;
 IF j.next_cursor IS NOT NULL THEN
  last_time:=(j.next_cursor::jsonb->>'at')::timestamptz; last_key:=j.next_cursor::jsonb->>'key';
  IF last_time IS NULL OR last_key IS NULL THEN RAISE EXCEPTION 'Invalid export cursor'; END IF;
 END IF;
 WITH live AS MATERIALIZED (
   SELECT i.event_key,i.occurred_at FROM public.veo_event_inbox i
    WHERE i.page_id=j.page_id AND i.received_at<=j.created_at AND i.payload<>'{}'
     AND (last_time IS NULL OR (i.occurred_at,i.event_key)>(last_time,last_key))
    ORDER BY 2,1 LIMIT 251
 ), history AS MATERIALIZED (
   -- Later archives cannot affect this page when there are 251 earlier live events.
   SELECT * FROM app_private.veo_report_history(j.page_id,j.created_at,coalesce(last_time,'-infinity'),
     (SELECT CASE WHEN count(*)=251 THEN max(occurred_at) ELSE 'infinity' END FROM live))
   WHERE last_time IS NULL OR (occurred_at,event_key)>(last_time,last_key)
   ORDER BY occurred_at,event_key LIMIT 251
 ), candidates AS MATERIALIZED (
  SELECT * FROM (
   SELECT * FROM live
   UNION ALL SELECT h.event_key,h.occurred_at FROM history h
  ) u ORDER BY 2,1 LIMIT 251
 ), batch AS MATERIALIZED (
  SELECT c.*,coalesce(h.msgs,app_private.veo_report_messages(i.payload)) msgs
  FROM (SELECT * FROM candidates ORDER BY occurred_at,event_key LIMIT 250) c
  LEFT JOIN history h USING(event_key) LEFT JOIN public.veo_event_inbox i USING(event_key)
 ), filtered AS (
  SELECT event_key,occurred_at,(SELECT jsonb_agg(v ORDER BY n) FROM jsonb_array_elements(msgs) WITH ORDINALITY x(v,n)
    WHERE allowed IS NULL OR (CASE WHEN v->>'s'=fb THEN v->>'r' ELSE v->>'s' END)=ANY(allowed)) AS messages
  FROM batch
 )
 SELECT jsonb_build_object('events',coalesce(jsonb_agg(to_jsonb(f) ORDER BY occurred_at,event_key) FILTER(WHERE messages IS NOT NULL),'[]'),
  'processed',count(*),'cursor',CASE WHEN (SELECT count(*) FROM candidates)>250 THEN
   (SELECT jsonb_build_object('at',occurred_at,'key',event_key)::text FROM batch ORDER BY occurred_at DESC,event_key DESC LIMIT 1) END)
 INTO result FROM filtered f;
 -- Count people once across all checkpoints, without persisting a list of customer IDs.
 IF result->>'cursor' IS NULL AND last_time IS NULL THEN
  -- Single-page exports already have all filtered messages in memory.
  SELECT count(DISTINCT nullif(CASE WHEN v->>'s'=fb THEN v->>'r' ELSE v->>'s' END,'')) INTO unique_count
    FROM jsonb_array_elements(result->'events') ev CROSS JOIN LATERAL jsonb_array_elements(ev->'messages') v;
  result:=result||jsonb_build_object('conversations',unique_count);
 ELSIF result->>'cursor' IS NULL THEN
  WITH messages AS (
   SELECT app_private.veo_report_messages(i.payload) AS msgs FROM public.veo_event_inbox i
    WHERE i.page_id=j.page_id AND i.received_at<=j.created_at AND i.payload<>'{}'
   UNION ALL SELECT h.msgs FROM app_private.veo_report_history(j.page_id,j.created_at) h
  ), people AS (SELECT CASE WHEN v->>'s'=fb THEN v->>'r' ELSE v->>'s' END AS psid
    FROM messages CROSS JOIN LATERAL jsonb_array_elements(msgs) v)
  SELECT count(DISTINCT psid) INTO unique_count FROM people WHERE psid<>'' AND (allowed IS NULL OR psid=ANY(allowed));
  result:=result||jsonb_build_object('conversations',unique_count);
 END IF;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app_private.veo_sender_hint(text),app_private.veo_report_messages(jsonb),app_private.veo_project_history(integer,text[]),
 app_private.veo_history_ready(uuid),app_private.veo_report_history(uuid,timestamptz,timestamptz,timestamptz),
 public.veo_export_history(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.veo_export_history(uuid,uuid) TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('202612150005','Verified private reporting history for workspace exports and demographic evidence');
NOTIFY pgrst,'reload schema';
COMMIT;
