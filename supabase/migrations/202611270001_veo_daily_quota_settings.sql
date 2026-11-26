BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- Overrides are separate from immutable planning/payroll snapshots. A cleared
-- row retains its version so an old form cannot recreate an obsolete setting.
CREATE TABLE veo_daily_settings (
 user_id uuid NOT NULL REFERENCES veo_accounts(user_id),work_date date NOT NULL,
 quota integer CHECK(quota BETWEEN 0 AND 10000),percent integer CHECK(percent BETWEEN 0 AND 100),
 reason text NOT NULL CHECK(length(reason) BETWEEN 3 AND 500),
 updated_by uuid NOT NULL REFERENCES users(id),updated_at timestamptz NOT NULL DEFAULT now(),
 version integer NOT NULL DEFAULT 1,PRIMARY KEY(user_id,work_date)
);
CREATE TABLE veo_daily_setting_requests (
 request_id uuid PRIMARY KEY,actor_id uuid NOT NULL REFERENCES users(id),
 user_id uuid NOT NULL REFERENCES veo_accounts(user_id),work_date date NOT NULL,
 payload jsonb NOT NULL,result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE veo_daily_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE veo_daily_setting_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON veo_daily_settings,veo_daily_setting_requests FROM PUBLIC,anon,authenticated;
GRANT ALL ON veo_daily_settings,veo_daily_setting_requests TO service_role;
CREATE INDEX veo_daily_settings_audit ON veo_audit(entity_id,(after_value->>'work_date'),created_at DESC,id DESC) WHERE action='daily_quota_settings';

-- Reconciliation must accept the same whole percentages as the daily editor.
ALTER TABLE veo_salary_days DROP CONSTRAINT veo_salary_days_rate_check;
ALTER TABLE veo_salary_days ADD CONSTRAINT veo_salary_days_rate_check CHECK(rate BETWEEN 0 AND 100);

CREATE FUNCTION veo_daily_target(p_user uuid,p_day date,p_base integer) RETURNS integer
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT greatest(1,coalesce((SELECT quota FROM veo_daily_settings WHERE user_id=p_user AND work_date=p_day),p_base,1))
$$;
CREATE FUNCTION veo_daily_rate(p_user uuid,p_day date,p_base integer) RETURNS integer
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT coalesce((SELECT percent FROM veo_daily_settings WHERE user_id=p_user AND work_date=p_day),p_base)
$$;

-- All planning callers share the same override, including automatic refreshes.
ALTER FUNCTION veo_target(uuid,date) RENAME TO veo_target_before_daily_settings;
CREATE FUNCTION veo_target(p_user uuid,p_day date) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET jit=off AS $$
DECLARE q integer;BEGIN
 SELECT quota INTO q FROM veo_daily_settings WHERE user_id=p_user AND work_date=p_day;
 IF q IS NOT NULL THEN RETURN greatest(1,q);END IF;
 RETURN veo_target_before_daily_settings(p_user,p_day);
END $$;
ALTER FUNCTION veo_operating_quota(uuid,date) RENAME TO veo_operating_quota_before_daily_settings;
CREATE FUNCTION veo_operating_quota(p_user uuid,p_day date) RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
 SELECT coalesce((SELECT quota FROM veo_daily_settings WHERE user_id=p_user AND work_date=p_day),veo_operating_quota_before_daily_settings(p_user,p_day))
$$;

DO $migration$
DECLARE definition text;needle text;fn regprocedure;n integer;
BEGIN
 definition:=pg_get_functiondef('veo_salary_before_incentives(uuid,date)'::regprocedure);
 needle:='rate:=CASE WHEN EXISTS(SELECT 1 FROM veo_accounts WHERE user_id=p_user AND role=''manager'') OR (cd>=target AND dd>=target) THEN 40 ELSE 35 END;';
 IF strpos(definition,needle)=0 THEN RAISE EXCEPTION 'Daily salary integration point changed';END IF;
 EXECUTE replace(definition,needle,'rate:=veo_daily_rate(p_user,p_day,CASE WHEN EXISTS(SELECT 1 FROM veo_accounts WHERE user_id=p_user AND role=''manager'') OR (cd>=target AND dd>=target) THEN 40 ELSE 35 END);');

 FOREACH fn IN ARRAY ARRAY['veo_finance_days(uuid,date,date,uuid,uuid)'::regprocedure,'veo_salary_report(uuid,date,date,uuid,uuid)'::regprocedure] LOOP
  definition:=pg_get_functiondef(fn);
  needle:='CASE WHEN w.role=''manager'' OR (coalesce(c.cd,0)>=coalesce(t.target,1) AND coalesce(c.dd,0)>=coalesce(t.target,1)) THEN 40 ELSE 35 END AS rate';
  IF strpos(definition,needle)=0 THEN RAISE EXCEPTION 'Daily finance integration point changed: %',fn;END IF;
  definition:=replace(definition,needle,'veo_daily_rate(w.user_id,d::date,CASE WHEN w.role=''manager'' OR (coalesce(c.cd,0)>=coalesce(t.target,1) AND coalesce(c.dd,0)>=coalesce(t.target,1)) THEN 40 ELSE 35 END) AS rate');
  definition:=replace(definition,'coalesce(t.target,1)','veo_daily_target(w.user_id,d::date,t.target)');
  definition:=replace(definition,'Verified completion-day order values and actual 35%/40% commissions.','Verified completion-day order values and effective daily commissions, including supervisor overrides.');
  -- An explicit quota is a complete recorded input even before the planner runs.
  definition:=replace(definition,'NOT EXISTS(SELECT 1 FROM veo_daily_targets t WHERE t.user_id=a.user_id AND t.work_date=veo_today())','NOT EXISTS(SELECT 1 FROM veo_daily_targets t WHERE t.user_id=a.user_id AND t.work_date=veo_today()) AND NOT EXISTS(SELECT 1 FROM veo_daily_settings ds WHERE ds.user_id=a.user_id AND ds.work_date=veo_today() AND ds.quota IS NOT NULL)');
  definition:=replace(definition,'''rate'',f.rate,','''rate'',f.rate,''daily_settings'',(SELECT to_jsonb(ds) FROM veo_daily_settings ds WHERE ds.user_id=f.user_id AND ds.work_date=f.day),');
  EXECUTE definition;
 END LOOP;

 definition:=rtrim(pg_get_viewdef('veo_calendar_order_values'::regclass,true),E';\n ');
 definition:=replace(definition,'COALESCE(d.target, 1)','veo_daily_target(f.seller_id,f.done_date,d.target)');
 -- Only the workspace commission CASE is replaced. Preserve legacy rows,
 -- whole-day rounding, per-Page apportionment and additional deal incentives.
 SELECT count(*) INTO n FROM regexp_matches(definition,'f.currency,\s+CASE[\s\S]*?ELSE 35\s+END AS rate','g');
 IF n<>1 THEN RAISE EXCEPTION 'Daily calendar rate integration point changed';END IF;
 definition:=regexp_replace(definition,'(f.currency,\s+)(CASE[\s\S]*?ELSE 35\s+END) AS rate','\1veo_daily_rate(f.seller_id,f.done_date,\2) AS rate');
 EXECUTE 'CREATE OR REPLACE VIEW veo_calendar_order_values AS '||definition;

 definition:=pg_get_functiondef('veo_salary(uuid,date)'::regprocedure);
 needle:='''manager_immunity'',EXISTS(SELECT 1 FROM veo_accounts WHERE user_id=p_user AND role=''manager''))';
 IF strpos(definition,needle)=0 THEN RAISE EXCEPTION 'Daily salary metadata integration point changed';END IF;
 EXECUTE replace(definition,needle,'''manager_immunity'',EXISTS(SELECT 1 FROM veo_accounts WHERE user_id=p_user AND role=''manager''),''daily_settings'',(SELECT to_jsonb(ds) FROM veo_daily_settings ds WHERE ds.user_id=p_user AND ds.work_date=p_day))');
END $migration$;

CREATE FUNCTION veo_daily_settings_context(p_actor uuid,p_worker uuid,p_day date) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET jit=off AS $$
DECLARE a veo_accounts;w veo_accounts;launch date;q integer;cd integer;dd integer;base integer;s jsonb;BEGIN
 SELECT * INTO a FROM veo_accounts WHERE user_id=p_actor AND active;
 SELECT * INTO w FROM veo_accounts WHERE user_id=p_worker;
 IF a.user_id IS NULL OR NOT EXISTS(SELECT 1 FROM users WHERE id=p_actor AND is_active) OR a.role NOT IN('owner','manager','team_leader') OR w.user_id IS NULL OR w.tenant_id<>a.tenant_id OR w.role NOT IN('member','manager') OR p_worker NOT IN(SELECT veo_branch(p_actor)) OR p_worker=p_actor THEN RAISE EXCEPTION 'Choose an employee in your supervised branch' USING ERRCODE='42501';END IF;
 SELECT (launch_at AT TIME ZONE 'Asia/Manila')::date INTO launch FROM veo_tenants WHERE id=a.tenant_id;
 IF p_day IS NULL OR launch IS NULL OR p_day<greatest(launch,(w.enrolled_at AT TIME ZONE 'Asia/Manila')::date) OR p_day>veo_today()+31 OR (w.departed_at IS NOT NULL AND p_day>(w.departed_at AT TIME ZONE 'Asia/Manila')::date) THEN RAISE EXCEPTION 'Choose an employment date since launch, up to 31 days ahead';END IF;
 SELECT to_jsonb(ds) INTO s FROM veo_daily_settings ds WHERE user_id=p_worker AND work_date=p_day;
 SELECT target INTO q FROM veo_daily_targets WHERE user_id=p_worker AND work_date=p_day;
 IF q IS NOT NULL OR s->>'quota' IS NOT NULL THEN q:=veo_daily_target(p_worker,p_day,q);END IF;
 SELECT count(*) FILTER(WHERE closed_date=p_day)::int,count(*) FILTER(WHERE done_date=p_day)::int INTO cd,dd FROM veo_sales_facts WHERE seller_id=p_worker AND (closed_date=p_day OR done_date=p_day);
 base:=CASE WHEN w.role='manager' OR (cd>=q AND dd>=q) THEN 40 ELSE 35 END;
 RETURN jsonb_build_object('worker_id',p_worker,'work_date',p_day,'settings',s,'version',coalesce((s->>'version')::int,0),'target',q,'rate',veo_daily_rate(p_worker,p_day,base),'default_rate',base,'minimum_date',greatest(launch,(w.enrolled_at AT TIME ZONE 'Asia/Manila')::date),'maximum_date',least(veo_today()+31,coalesce((w.departed_at AT TIME ZONE 'Asia/Manila')::date,veo_today()+31)),
 'history',coalesce((SELECT jsonb_agg(to_jsonb(h)) FROM(SELECT v.created_at,u.name AS changed_by,v.reason,v.before_value,v.after_value FROM veo_audit v JOIN users u ON u.id=v.actor_id WHERE v.entity_id=p_worker AND v.tenant_id=a.tenant_id AND v.action='daily_quota_settings' AND v.after_value->>'work_date'=p_day::text ORDER BY v.created_at DESC,v.id DESC LIMIT 10) h),'[]'));
END $$;

CREATE FUNCTION veo_save_daily_settings(p_actor uuid,p_worker uuid,p_day date,p_quota integer,p_percent integer,p_reason text,p_expected integer,p_request uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET jit=off AS $$
DECLARE ctx jsonb;old jsonb;payload jsonb;prior veo_daily_setting_requests;result jsonb;BEGIN
 ctx:=veo_daily_settings_context(p_actor,p_worker,p_day);
 IF p_request IS NULL OR p_expected IS NULL OR p_expected<0 OR p_quota NOT BETWEEN 0 AND 10000 OR p_percent NOT BETWEEN 0 AND 100 OR p_reason IS NULL OR length(trim(p_reason)) NOT BETWEEN 3 AND 500 THEN RAISE EXCEPTION 'Enter a quota of 0 to 10000, a whole percentage of 0 to 100, and a reason of 3 to 500 characters';END IF;
 payload:=jsonb_build_object('quota',p_quota,'percent',p_percent,'reason',trim(p_reason),'expected',p_expected);
 PERFORM pg_advisory_xact_lock(hashtextextended('daily-settings:'||p_worker::text||':'||p_day,0));
 SELECT * INTO prior FROM veo_daily_setting_requests WHERE request_id=p_request;
 IF FOUND THEN
  IF prior.actor_id<>p_actor OR prior.user_id<>p_worker OR prior.work_date<>p_day OR prior.payload<>payload THEN RAISE EXCEPTION 'Request already used for different daily settings' USING ERRCODE='23505';END IF;
  RETURN prior.result;
 END IF;
 SELECT to_jsonb(ds) INTO old FROM veo_daily_settings ds WHERE user_id=p_worker AND work_date=p_day;
 IF coalesce((old->>'version')::int,0)<>p_expected THEN RAISE EXCEPTION 'Daily settings changed. Reload before saving' USING ERRCODE='23505';END IF;
 INSERT INTO veo_daily_settings(user_id,work_date,quota,percent,reason,updated_by) VALUES(p_worker,p_day,p_quota,p_percent,trim(p_reason),p_actor)
 ON CONFLICT(user_id,work_date) DO UPDATE SET quota=excluded.quota,percent=excluded.percent,reason=excluded.reason,updated_by=p_actor,updated_at=now(),version=veo_daily_settings.version+1;
 INSERT INTO veo_audit(tenant_id,actor_id,action,entity_id,before_value,after_value,reason) SELECT tenant_id,p_actor,'daily_quota_settings',p_worker,old,to_jsonb(ds),trim(p_reason) FROM veo_daily_settings ds JOIN veo_accounts a ON a.user_id=ds.user_id WHERE ds.user_id=p_worker AND ds.work_date=p_day;
 IF p_day<=veo_today() THEN INSERT INTO veo_salary_reconciliation(user_id,work_date) VALUES(p_worker,p_day) ON CONFLICT(user_id,work_date) DO UPDATE SET queued_at=now();END IF;
 result:=veo_daily_settings_context(p_actor,p_worker,p_day);
 INSERT INTO veo_daily_setting_requests(request_id,actor_id,user_id,work_date,payload,result) VALUES(p_request,p_actor,p_worker,p_day,payload,result);
 RETURN result;
END $$;

ALTER FUNCTION veo_daily_settings_context(uuid,uuid,date) SET statement_timeout='8s';
ALTER FUNCTION veo_save_daily_settings(uuid,uuid,date,integer,integer,text,integer,uuid) SET statement_timeout='8s';
ALTER FUNCTION veo_save_daily_settings(uuid,uuid,date,integer,integer,text,integer,uuid) SET lock_timeout='2s';

DO $$ DECLARE f record;BEGIN FOR f IN SELECT oid::regprocedure sig FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN('veo_daily_target','veo_daily_rate','veo_target','veo_target_before_daily_settings','veo_operating_quota','veo_operating_quota_before_daily_settings','veo_daily_settings_context','veo_save_daily_settings') LOOP EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated',f.sig);EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',f.sig);END LOOP;END $$;
INSERT INTO app_private.schema_migrations(version,description) VALUES('202611270001','Audited employee daily quota and commission overrides with supervised branch access and salary reconciliation') ON CONFLICT(version) DO NOTHING;
NOTIFY pgrst,'reload schema';
COMMIT;
