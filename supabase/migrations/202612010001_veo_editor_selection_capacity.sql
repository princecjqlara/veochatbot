BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='8s';

-- The route prefilter does not cover the per-inquiry worker selection. Avoid
-- full discipline/membership checks for staff who cannot receive that offer.
-- Keep the authoritative predicate and the existing fair-turn ordering.
DO $migration$
DECLARE source text;definition text;eligibility text;
 old_sql text:='WHERE veo_dispatch_editor_allowed(a.user_id,d.team_id,d.page_id,d.chat_id,p_now)';
 new_sql text:=$replacement$WHERE a.active AND a.role IN('member','manager')
   AND r.status='ready' AND r.expires_at>p_now
   AND EXISTS(SELECT 1 FROM veo_teams team WHERE team.id=d.team_id AND team.tenant_id=a.tenant_id
    AND team.manager_id=CASE WHEN a.role='manager' THEN a.user_id ELSE a.parent_id END)
   AND veo_dispatch_editor_allowed(a.user_id,d.team_id,d.page_id,d.chat_id,p_now)$replacement$;
BEGIN
 SELECT prosrc INTO source FROM pg_proc WHERE oid='public.veo_automatic_intake_tick(uuid,timestamptz)'::regprocedure;
 IF strpos(source,new_sql)>0 AND strpos(source,old_sql)=0 THEN RETURN;END IF;
 IF strpos(source,old_sql)=0 OR length(source)-length(replace(source,old_sql,''))<>length(old_sql) THEN
  RAISE EXCEPTION 'Unexpected editor selection implementation; preserve it for review';
 END IF;
 SELECT prosrc INTO eligibility FROM pg_proc WHERE oid='public.veo_dispatch_editor_allowed_before_discipline(uuid,uuid,uuid,bigint,timestamptz)'::regprocedure;
 IF md5(regexp_replace(eligibility,'\s','','g'))<>'56ed32c70c8f4757fda0f31f0d460ba2' THEN
  RAISE EXCEPTION 'Editor eligibility changed; review selection preconditions';
 END IF;
 definition:=pg_get_functiondef('public.veo_automatic_intake_tick(uuid,timestamptz)'::regprocedure);
 EXECUTE replace(definition,source,replace(source,old_sql,new_sql));
END $migration$;

INSERT INTO app_private.schema_migrations(version,description)
VALUES('202612010001','Prefilter unavailable editor candidates before canonical eligibility checks; preserve permission checks and fair turns')
ON CONFLICT(version) DO NOTHING;
COMMIT;
