-- Isolated lab schema only. Never install as a hosted migration.
CREATE SCHEMA trial;
REVOKE ALL ON SCHEMA trial FROM PUBLIC;
CREATE TABLE trial.pages(page_id uuid PRIMARY KEY,facebook text NOT NULL UNIQUE);
CREATE TABLE trial.manifest(num integer PRIMARY KEY,page_id uuid NOT NULL REFERENCES trial.pages,
 rows smallint NOT NULL CHECK(rows BETWEEN 1 AND 250),complete boolean NOT NULL DEFAULT false,checksum text NOT NULL);
CREATE TABLE trial.calendar(page_id uuid NOT NULL REFERENCES trial.pages,at_time timestamptz NOT NULL,
 mid bytea NOT NULL,manual boolean NOT NULL,ord smallint,num int REFERENCES trial.manifest,
 PRIMARY KEY(page_id,mid),CHECK((num IS NULL)=(ord IS NULL)),CHECK(ord BETWEEN 0 AND 249));
CREATE UNIQUE INDEX trial_pos ON trial.calendar(num,ord) WHERE num IS NOT NULL;
CREATE TABLE trial.extras(event_key bytea NOT NULL, num int REFERENCES trial.manifest,ord smallint,
 PRIMARY KEY(num,ord),EXCLUDE USING hash(event_key WITH =));
CREATE TABLE trial.inbox(k text PRIMARY KEY,page_id uuid NOT NULL REFERENCES trial.pages,at_time timestamptz NOT NULL,
 original text NOT NULL);
CREATE FUNCTION trial.immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Protected replay identity'; END $$;
CREATE TRIGGER pin_page BEFORE UPDATE OR DELETE ON trial.pages FOR EACH ROW EXECUTE FUNCTION trial.immutable();
CREATE TRIGGER pin_link BEFORE UPDATE OR DELETE ON trial.calendar FOR EACH ROW WHEN (OLD.num IS NOT NULL) EXECUTE FUNCTION trial.immutable();
CREATE TRIGGER pin_extra BEFORE UPDATE OR DELETE ON trial.extras FOR EACH ROW EXECUTE FUNCTION trial.immutable();
CREATE TRIGGER pin_manifest BEFORE UPDATE OR DELETE ON trial.manifest FOR EACH ROW WHEN (OLD.complete) EXECUTE FUNCTION trial.immutable();

CREATE VIEW trial.replay AS
 SELECT e.event_key,e.num,e.ord FROM trial.extras e
 UNION ALL
 SELECT app_private.veo_archive_key(p.facebook||':messaging:'||app_private.veo_calendar_unpack_mid(c.mid)),c.num,c.ord
 FROM trial.calendar c JOIN trial.pages p USING(page_id) WHERE c.num IS NOT NULL;

CREATE FUNCTION trial.busy(k text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE ext text;tail text;
BEGIN
 IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'Fresh snapshots required';END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('veo-event-identity:'||k,0));
 IF EXISTS(SELECT FROM trial.extras x WHERE x.event_key=app_private.veo_archive_key(k)) THEN RETURN true; END IF;
 ext:=split_part(k,':',1);tail:=split_part(k,':',3);
 RETURN k=ext||':messaging:'||tail AND EXISTS(SELECT FROM trial.calendar c JOIN trial.pages p USING(page_id)
     WHERE p.facebook=ext AND c.mid=app_private.veo_calendar_pack_mid(tail) AND c.num IS NOT NULL);
END $$;
CREATE FUNCTION trial.reject_duplicate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF trial.busy(NEW.k) THEN RETURN NULL; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER check_replay BEFORE INSERT OR UPDATE OF k ON trial.inbox FOR EACH ROW EXECUTE FUNCTION trial.reject_duplicate();

-- Only this writer may assign a position. The caller supplies a previously
-- verified line. Recheck the original under a lock and move in one transaction.
CREATE FUNCTION trial.move(n int,pos int,line text) RETURNS text
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j jsonb:=line::jsonb; key text:=j->>'event_key'; src trial.inbox;
 m trial.manifest; ext text; candidate text; result text;
BEGIN
 SELECT * INTO STRICT m FROM trial.manifest WHERE num=n FOR UPDATE;
 IF pos IS NULL OR pos<0 OR pos>=m.rows OR m.complete THEN RAISE EXCEPTION 'Invalid position';END IF;
 IF trial.busy(key) OR EXISTS(SELECT FROM trial.replay r WHERE r.num=n AND r.ord=pos)
 THEN RAISE EXCEPTION 'Duplicate identity or position';END IF;
 SELECT * INTO STRICT src FROM trial.inbox WHERE k=key FOR UPDATE NOWAIT;
 IF src.original IS DISTINCT FROM line OR src.page_id<>m.page_id OR j->>'page_id' IS DISTINCT FROM m.page_id::text
   OR src.at_time IS DISTINCT FROM (j->>'occurred_at')::timestamptz OR j->>'status' IS DISTINCT FROM 'done'
   OR j->>'last_error' IS NOT NULL OR j->>'lease_until' IS NOT NULL
   OR ((j->>'received_at')::timestamptz<now()-interval '7 days') IS NOT TRUE
 THEN RAISE EXCEPTION 'Changed or protected source'; END IF;
 SELECT facebook INTO STRICT ext FROM trial.pages WHERE page_id=m.page_id;
 candidate:=split_part(key,':',3);
 IF key=ext||':messaging:'||candidate AND candidate LIKE 'm\_%' THEN
  UPDATE trial.calendar SET num=n,ord=pos WHERE page_id=m.page_id AND at_time=src.at_time
    AND NOT manual AND num IS NULL AND mid=app_private.veo_calendar_pack_mid(candidate)
    AND get_byte(mid,0)=1 AND app_private.veo_calendar_unpack_mid(mid)=candidate;
  IF FOUND THEN result:='shared'; END IF;
 END IF;
 IF result IS NULL THEN
    INSERT INTO trial.extras VALUES(app_private.veo_archive_key(key),n,pos);
    result:='fallback';
 END IF;
 DELETE FROM trial.inbox WHERE k=key;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION trial.move(int,int,text) FROM PUBLIC;

CREATE FUNCTION trial.finish(n int,pg uuid,lines text[],expected text) RETURNS int
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE pos int:=0;item text;body bytea; m trial.manifest;
BEGIN
 body:=convert_to(array_to_string(lines,E'\n')||E'\n','UTF8');
 IF cardinality(lines) IS NULL OR cardinality(lines) NOT BETWEEN 1 AND 250 OR length(body)>262144
   OR encode(sha256(body),'hex') IS DISTINCT FROM expected THEN RAISE EXCEPTION 'Invalid chunk';END IF;
 INSERT INTO trial.manifest VALUES(n,pg,cardinality(lines),false,expected) ON CONFLICT DO NOTHING;
 SELECT * INTO STRICT m FROM trial.manifest WHERE num=n FOR UPDATE;
 IF m.page_id IS DISTINCT FROM pg OR m.checksum<>expected OR m.rows<>cardinality(lines) THEN RAISE EXCEPTION 'Manifest differs';END IF;
 IF NOT m.complete THEN
  FOR item IN SELECT l::jsonb->>'event_key' FROM unnest(lines) l ORDER BY 1 LOOP
   IF NOT pg_try_advisory_xact_lock(hashtextextended('veo-event-identity:'||item,0))
    THEN RAISE EXCEPTION 'Busy' USING ERRCODE='55P03';END IF;
  END LOOP;
  FOREACH item IN ARRAY lines LOOP
   PERFORM trial.move(n,pos,item);pos:=pos+1;
  END LOOP;
  UPDATE trial.manifest SET complete=true WHERE num=n;
 END IF;
 IF EXISTS(SELECT FROM unnest(lines) WITH ORDINALITY x(line,i)
  LEFT JOIN trial.replay r ON r.num=n AND r.ord=x.i-1
  WHERE r.event_key IS DISTINCT FROM app_private.veo_archive_key(x.line::jsonb->>'event_key'))
 THEN RAISE EXCEPTION 'Identity differs';END IF;
 RETURN m.rows;
END $$;
REVOKE ALL ON FUNCTION trial.finish(int,uuid,text[],text) FROM PUBLIC;
