BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';

-- One small checkpoint per worker. Changed financial dates continue to enter
-- the existing durable queue through the existing payment/eligibility triggers.
CREATE TABLE IF NOT EXISTS app_private.veo_salary_seed_state (
 user_id uuid PRIMARY KEY REFERENCES public.veo_accounts(user_id) ON DELETE CASCADE,
 work_date date NOT NULL
);
REVOKE ALL ON app_private.veo_salary_seed_state FROM PUBLIC,anon,authenticated;
-- This is a checkpoint cache; it must not prevent an otherwise valid account
-- removal. Upgrade an earlier preparation of this same migration as well.
DO $checkpoint_fk$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='app_private.veo_salary_seed_state'::regclass
  AND conname='veo_salary_seed_state_user_id_fkey' AND confdeltype<>'c') THEN
  ALTER TABLE app_private.veo_salary_seed_state DROP CONSTRAINT veo_salary_seed_state_user_id_fkey;
  ALTER TABLE app_private.veo_salary_seed_state ADD CONSTRAINT veo_salary_seed_state_user_id_fkey
   FOREIGN KEY(user_id) REFERENCES public.veo_accounts(user_id) ON DELETE CASCADE;
 END IF;
END $checkpoint_fk$;

DO $migration$
DECLARE source text;definition text;
 old_sql text:='INSERT INTO veo_salary_reconciliation(user_id,work_date) VALUES(a.user_id,veo_today()-1) ON CONFLICT DO NOTHING;';
 new_sql text:=$replacement$WITH seeded AS (
  INSERT INTO app_private.veo_salary_seed_state(user_id,work_date) VALUES(a.user_id,veo_today()-1)
  ON CONFLICT(user_id) DO UPDATE SET work_date=EXCLUDED.work_date
  WHERE app_private.veo_salary_seed_state.work_date<EXCLUDED.work_date RETURNING user_id,work_date
 ) INSERT INTO veo_salary_reconciliation(user_id,work_date) SELECT user_id,work_date FROM seeded ON CONFLICT DO NOTHING;$replacement$;
BEGIN
 SELECT prosrc INTO source FROM pg_proc WHERE oid='public.veo_maintenance()'::regprocedure;
 IF strpos(source,new_sql)>0 AND strpos(source,old_sql)=0 THEN RETURN;END IF;
 IF strpos(source,old_sql)=0 OR length(source)-length(replace(source,old_sql,''))<>length(old_sql) THEN
  RAISE EXCEPTION 'Unexpected salary maintenance; preserve it for review';
 END IF;
 definition:=pg_get_functiondef('public.veo_maintenance()'::regprocedure);
 EXECUTE replace(definition,source,replace(source,old_sql,new_sql));
END $migration$;

INSERT INTO app_private.schema_migrations(version,description)
VALUES('202612030003','Seed yesterday once per worker; retain durable correction queue and financial rules') ON CONFLICT(version) DO NOTHING;
COMMIT;
