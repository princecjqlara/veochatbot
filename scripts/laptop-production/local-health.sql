CREATE OR REPLACE FUNCTION public.veo_storage_status() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,app_private,local_backend_control AS $$
DECLARE state app_private.veo_storage_state;config local_backend_control.identity;bytes bigint;size bigint;free bigint;
fresh boolean;resources_fresh boolean;maintenance_ok boolean;status text;pressure boolean;reasons jsonb:='[]';BEGIN
 SELECT * INTO STRICT config FROM local_backend_control.identity WHERE singleton;
 IF config.database_name<>current_database() THEN RAISE EXCEPTION 'Production database identity differs';END IF;
 SELECT * INTO state FROM app_private.veo_storage_state WHERE singleton;
 bytes:=pg_database_size(current_database());size:=(state.metrics->>'disk_size_bytes')::bigint;free:=(state.metrics->>'disk_available_bytes')::bigint;
 fresh:=coalesce(state.metrics_ok_at>now()-interval '3 minutes' AND state.metrics_checked_at=state.metrics_ok_at,false);
 resources_fresh:=coalesce(state.resource_metrics_at>now()-interval '3 minutes',false);
 maintenance_ok:=coalesce(state.maintenance_at>now()-interval '20 minutes',false);
 IF (state.resource_metrics->>'memory_available_bytes')::numeric<134217728 THEN reasons:=reasons||'"low_memory"'::jsonb;END IF;
 IF (state.resource_metrics->>'cpu_busy_fraction')::numeric>0.95 THEN reasons:=reasons||'"high_cpu"'::jsonb;END IF;
 pressure:=reasons<>'[]';
 IF NOT fresh OR NOT resources_fresh THEN status:='unknown';
 ELSIF bytes>=config.database_budget_bytes OR free<=config.disk_reserve_bytes THEN status:='critical';
 ELSIF bytes>=config.database_budget_bytes*0.8 OR free<=config.disk_reserve_bytes*2 THEN status:='warning';ELSE status:='healthy';END IF;
 RETURN jsonb_build_object('backend','local','status',status,'database_bytes',bytes,'database_budget_bytes',config.database_budget_bytes,
  'disk_size_bytes',size,'disk_available_bytes',free,'disk_reserve_bytes',config.disk_reserve_bytes,
  'metrics_fresh',fresh,'metrics_checked_at',state.metrics_checked_at,'metrics_ok_at',state.metrics_ok_at,'wal_bytes',state.metrics->'wal_bytes',
  'maintenance_at',state.maintenance_at,'maintenance_cleared',0,'maintenance_healthy',maintenance_ok,'resources',state.resource_metrics,
  'resource_metrics_fresh',resources_fresh,'resource_metrics_at',state.resource_metrics_at,'resource_pressure',pressure,
  'resource_pressure_reasons',reasons,'optional_work_paused',status IN('unknown','critical') OR pressure OR NOT maintenance_ok,'checked_at',clock_timestamp());
END $$;

CREATE OR REPLACE FUNCTION public.veo_record_storage_metrics(p_metrics jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app_private,local_backend_control AS $$
DECLARE key text;BEGIN
 IF p_metrics->>'available' IS DISTINCT FROM 'true' OR p_metrics->>'source' IS DISTINCT FROM 'veo-local-host' THEN RAISE EXCEPTION 'Measured local host metrics required';END IF;
 FOREACH key IN ARRAY ARRAY['disk_size_bytes','disk_available_bytes','memory_total_bytes','memory_available_bytes','cpu_count','cpu_busy_fraction'] LOOP
  IF jsonb_typeof(p_metrics->key) IS DISTINCT FROM 'number' OR (p_metrics->>key)::numeric<0 THEN RAISE EXCEPTION 'Invalid local host metrics';END IF;
 END LOOP;
 IF (p_metrics->>'disk_size_bytes')::numeric<=0 OR (p_metrics->>'disk_available_bytes')::numeric>(p_metrics->>'disk_size_bytes')::numeric
  OR (p_metrics->>'memory_total_bytes')::numeric<=0 OR (p_metrics->>'memory_available_bytes')::numeric>(p_metrics->>'memory_total_bytes')::numeric
  OR (p_metrics->>'cpu_count')::numeric<1 OR (p_metrics->>'cpu_busy_fraction')::numeric>1 THEN RAISE EXCEPTION 'Local metric values differ';END IF;
 UPDATE app_private.veo_storage_state SET metrics=p_metrics,metrics_checked_at=clock_timestamp(),metrics_ok_at=clock_timestamp(),
   resource_metrics=p_metrics,resource_metrics_at=clock_timestamp() WHERE singleton;
 RETURN public.veo_storage_status();
END $$;

CREATE OR REPLACE FUNCTION public.veo_storage_maintenance() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app_private AS $$ BEGIN
 IF NOT pg_try_advisory_xact_lock(hashtext('veo_storage_maintenance')) THEN RETURN jsonb_build_object('skipped',true);END IF;
 UPDATE app_private.veo_storage_state SET maintenance_at=clock_timestamp(),maintenance_cleared=0 WHERE singleton;
 RETURN jsonb_build_object('completed_event_payloads_cleared',0,'contacts_deleted',0,'tags_deleted',0,'financial_records_deleted',0,'dedupe_keys_deleted',0);
END $$;
REVOKE ALL ON FUNCTION public.veo_storage_status(),public.veo_record_storage_metrics(jsonb),public.veo_storage_maintenance() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.veo_storage_status(),public.veo_record_storage_metrics(jsonb),public.veo_storage_maintenance() TO service_role;
