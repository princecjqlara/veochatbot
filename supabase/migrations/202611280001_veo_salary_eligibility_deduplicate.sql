BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='8s';

-- Several Closed Deals can share one seller and Philippine work date.
-- Queue that salary date once when the client's eligibility changes.
DO $migration$
DECLARE definition text;source text;
 old_sql text:='SELECT seller_id,(occurred_at AT TIME ZONE ''Asia/Manila'')::date FROM veo_closed_deals WHERE voided_at IS NULL AND contact_id=NEW.id';
 new_sql text:='SELECT DISTINCT seller_id,(occurred_at AT TIME ZONE ''Asia/Manila'')::date FROM veo_closed_deals WHERE voided_at IS NULL AND contact_id=NEW.id';
BEGIN
 SELECT prosrc INTO source FROM pg_proc WHERE oid='public.veo_salary_eligibility_changed()'::regprocedure;
 IF strpos(source,new_sql)>0 AND strpos(source,old_sql)=0 THEN RETURN;END IF;
 IF strpos(source,old_sql)=0 OR length(source)-length(replace(source,old_sql,''))<>length(old_sql) THEN
  RAISE EXCEPTION 'Unexpected salary eligibility trigger; preserve it for review';
 END IF;
 definition:=pg_get_functiondef('public.veo_salary_eligibility_changed()'::regprocedure);
 EXECUTE replace(definition,source,replace(source,old_sql,new_sql));
END $migration$;

INSERT INTO app_private.schema_migrations(version,description)
VALUES('202611280001','Deduplicate seller and salary dates when receipt approval changes a client stage')
ON CONFLICT(version) DO NOTHING;
COMMIT;
