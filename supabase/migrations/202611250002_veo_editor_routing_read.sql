BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='8s';

-- The route sort used to call the full discipline/permission/membership
-- predicate for every account, including staff who cannot receive an offer.
-- Apply its cheap necessary conditions first, then keep the canonical guard.
DO $migration$
DECLARE source text;definition text;eligibility text;
 old_sql text:='EXISTS(SELECT 1 FROM veo_accounts w WHERE veo_dispatch_editor_allowed(w.user_id,t.id,inquiry.page_id,l.chat_id,p_now)) DESC,';
 new_sql text:=$replacement$EXISTS(SELECT 1 FROM veo_accounts w
     JOIN veo_intake_readiness ready ON ready.user_id=w.user_id AND ready.status='ready' AND ready.expires_at>p_now
     WHERE w.active AND w.role IN('member','manager') AND w.tenant_id=t.tenant_id
      AND t.manager_id=CASE WHEN w.role='manager' THEN w.user_id ELSE w.parent_id END
      AND veo_dispatch_editor_allowed(w.user_id,t.id,inquiry.page_id,l.chat_id,p_now)) DESC,$replacement$;
BEGIN
 SELECT prosrc INTO source FROM pg_proc WHERE oid='public.veo_automatic_intake_tick(uuid,timestamptz)'::regprocedure;
 IF strpos(source,new_sql)>0 AND strpos(source,old_sql)=0 THEN RETURN;END IF;
 IF strpos(source,old_sql)=0 OR length(source)-length(replace(source,old_sql,''))<>length(old_sql) THEN
  RAISE EXCEPTION 'Unexpected editor routing implementation; preserve it for review';
 END IF;
 SELECT prosrc INTO eligibility FROM pg_proc WHERE oid='public.veo_dispatch_editor_allowed_before_discipline(uuid,uuid,uuid,bigint,timestamptz)'::regprocedure;
 IF md5(regexp_replace(eligibility,'\s','','g'))<>'56ed32c70c8f4757fda0f31f0d460ba2' THEN
  RAISE EXCEPTION 'Editor eligibility changed; review routing preconditions';
 END IF;
 definition:=pg_get_functiondef('public.veo_automatic_intake_tick(uuid,timestamptz)'::regprocedure);
 EXECUTE replace(definition,source,replace(source,old_sql,new_sql));
END $migration$;

INSERT INTO app_private.schema_migrations(version,description)
VALUES('202611250002','Avoid repeated full eligibility checks for unavailable staff while retaining canonical editor permissions and routing order')
ON CONFLICT(version) DO NOTHING;
COMMIT;
