BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='10s';

-- 8 days of hourly samples per database. A missed hour is never zero growth.
CREATE TABLE app_private.veo_growth_samples(
 shard smallint NOT NULL CHECK(shard IN (1,2)),
 slot smallint NOT NULL CHECK(slot BETWEEN 0 AND 191),
 sampled_at timestamptz NOT NULL, bytes bigint NOT NULL CHECK(bytes>0),
 PRIMARY KEY(shard,slot)
);
CREATE TABLE app_private.veo_owner_capacity(
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 measured_at timestamptz, bytes bigint, disk_free bigint, disk_size bigint,
 available boolean NOT NULL
);
REVOKE ALL ON app_private.veo_growth_samples,app_private.veo_owner_capacity FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app_private.veo_growth_sample(which integer,amount bigint,stamp timestamptz)
RETURNS void LANGUAGE sql SET search_path=pg_catalog AS $$
 INSERT INTO app_private.veo_growth_samples AS old(shard,slot,sampled_at,bytes)
 VALUES(which,mod(floor(extract(epoch FROM stamp)/3600)::bigint,192),stamp,amount)
 ON CONFLICT(shard,slot) DO UPDATE SET sampled_at=excluded.sampled_at,bytes=excluded.bytes
 WHERE old.sampled_at<excluded.sampled_at-interval '7 days'
$$;

CREATE FUNCTION app_private.veo_sample_core() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM app_private.veo_growth_sample(1,pg_database_size(current_database()),statement_timestamp());
 RETURN NULL;
END $$;
CREATE TRIGGER sample_core_growth AFTER UPDATE OF maintenance_at ON app_private.veo_storage_state
 FOR EACH ROW WHEN (NEW.maintenance_at IS DISTINCT FROM OLD.maintenance_at)
 EXECUTE FUNCTION app_private.veo_sample_core();

CREATE FUNCTION app_private.veo_sample_owner(sample jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE stamp timestamptz; amount bigint; free bigint; capacity bigint;
BEGIN
 IF sample->>'available'='true' AND sample->>'sample_epoch' ~ '^[0-9]{10}$'
    AND sample->>'database_bytes' ~ '^[1-9][0-9]{0,14}$'
    AND sample->>'disk_available_bytes' ~ '^[0-9]{1,15}$'
    AND sample->>'disk_size_bytes' ~ '^[1-9][0-9]{0,14}$' THEN
    stamp:=to_timestamp((sample->>'sample_epoch')::bigint);
    amount:=(sample->>'database_bytes')::bigint;
    free:=(sample->>'disk_available_bytes')::bigint;
    capacity:=(sample->>'disk_size_bytes')::bigint;
 END IF;
 IF stamp IS NULL OR stamp NOT BETWEEN statement_timestamp()-interval '3 minutes' AND statement_timestamp()+interval '30 seconds'
    OR free>capacity THEN
    INSERT INTO app_private.veo_owner_capacity(available) VALUES(false)
    ON CONFLICT(singleton) DO UPDATE SET available=false;
    RETURN;
 END IF;
 INSERT INTO app_private.veo_owner_capacity AS old(measured_at,bytes,disk_free,disk_size,available)
 VALUES(stamp,amount,free,capacity,true) ON CONFLICT(singleton) DO UPDATE
 SET measured_at=excluded.measured_at,bytes=excluded.bytes,disk_free=excluded.disk_free,
     disk_size=excluded.disk_size,available=true
 WHERE old.measured_at IS NULL OR old.measured_at<=excluded.measured_at;
 PERFORM app_private.veo_growth_sample(2,amount,stamp);
END $$;

CREATE FUNCTION app_private.veo_growth_estimate(which integer,amount bigint) RETURNS jsonb
LANGUAGE sql STABLE STRICT SET search_path=pg_catalog AS $$
 WITH baselines AS (
   SELECT h, s.bytes,extract(epoch FROM statement_timestamp()-s.sampled_at) seconds
   FROM (VALUES(6),(24),(168)) windows(h)
   CROSS JOIN LATERAL (
     SELECT bytes,sampled_at FROM app_private.veo_growth_samples
     WHERE shard=which AND sampled_at BETWEEN statement_timestamp()-make_interval(hours=>h+1)
       AND statement_timestamp()-make_interval(hours=>h)
     ORDER BY sampled_at DESC LIMIT 1
   ) s
 ), measured AS (
   SELECT max(ceil((amount-bytes)*86400/seconds))::bigint daily,
     max(amount-bytes) FILTER(WHERE h=24) day_delta FROM baselines
 ), risk AS (
   SELECT *,greatest(28687258,daily) stress FROM measured
 )
 SELECT jsonb_build_object('database_bytes',amount,'delta_24h_bytes',day_delta,
    'observed_daily_bytes',daily,'stress_daily_bytes',stress,
    'remaining_bytes',400000000-amount,
    'full_days',greatest(0,(399999999-amount)/stress),
    'week_at_risk',amount+stress*7>=400000000,
    'pause_growth',amount>=350000000 OR amount+stress*3>=400000000)
 FROM risk
$$;

CREATE FUNCTION app_private.veo_growth_status(amount bigint) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE remote app_private.veo_owner_capacity; fresh boolean; primary_state jsonb; secondary_state jsonb;
BEGIN
 primary_state:=app_private.veo_growth_estimate(1,amount);
 SELECT * INTO remote FROM app_private.veo_owner_capacity WHERE singleton;
 fresh:=coalesce(remote.available AND remote.measured_at BETWEEN statement_timestamp()-interval '3 minutes'
       AND statement_timestamp()+interval '30 seconds',false);
 IF fresh THEN
   secondary_state:=app_private.veo_growth_estimate(2,remote.bytes)||jsonb_build_object(
       'disk_available_bytes',remote.disk_free,'disk_size_bytes',remote.disk_size,
       'disk_pressure',remote.disk_free<=536870912 OR remote.disk_free*10<=remote.disk_size*3);
 END IF;
 RETURN jsonb_build_object('core',primary_state,'owner',secondary_state,'owner_fresh',fresh,
    'owner_checked_at',remote.measured_at,'pause_imports',
    coalesce((primary_state->>'pause_growth')::boolean,true) OR NOT fresh
    OR coalesce((secondary_state->>'pause_growth')::boolean,true)
    OR coalesce((secondary_state->>'disk_pressure')::boolean,true));
END $$;
REVOKE ALL ON FUNCTION app_private.veo_growth_sample(integer,bigint,timestamptz),
 app_private.veo_sample_core(),app_private.veo_sample_owner(jsonb),
 app_private.veo_growth_estimate(integer,bigint),app_private.veo_growth_status(bigint)
 FROM PUBLIC,anon,authenticated,service_role;

-- Extend the existing owner-only status and service checkpoint. Preserve the
-- deployed physical capacity checks and independent financial/receipt paths.
DO $patch$
DECLARE def text;anchor text;
BEGIN
 def:=pg_get_functiondef('public.veo_storage_status()'::regprocedure);
 anchor:='RETURN result||jsonb_build_object(''resource_metrics_fresh''';
 IF strpos(def,anchor)=0 OR strpos(def,'optional_work_paused')=0 THEN RAISE EXCEPTION 'Unexpected storage status'; END IF;
 EXECUTE replace(def,anchor,$sql$IF EXISTS(SELECT FROM veo_routing.calendar_batches) THEN
  result:=result||jsonb_build_object('growth',app_private.veo_growth_status((result->>'database_bytes')::bigint));
 END IF;
 $sql$||anchor);
 def:=pg_get_functiondef('public.veo_record_storage_metrics(jsonb)'::regprocedure);
 anchor:='RETURN veo_storage_status();';
 IF strpos(def,anchor)=0 THEN RAISE EXCEPTION 'Unexpected storage checkpoint'; END IF;
 EXECUTE replace(def,anchor,$sql$IF p_metrics ? 'history_owner' THEN
  PERFORM app_private.veo_sample_owner(p_metrics->'history_owner');
 END IF;
 $sql$||anchor);
END $patch$;

-- Reuse the existing reporting, lease, export and private bucket checks.
-- One pair reserves at most 2 x 256 KiB. Staged files already count against
-- the rolling allowance and need only their missing copies on the data disk.
DO $patch$
DECLARE def text:=pg_get_functiondef('public.veo_event_archive_readiness()'::regprocedure);
 start_at int:=strpos(def,'-- Reserve the worst-case two copies');
BEGIN
 IF start_at=0 OR strpos(def,'veo_project_history')=0 OR strpos(def,'6000000')=0
    OR strpos(def,'WHERE created_at>=statement_timestamp()')=0 THEN
    RAISE EXCEPTION 'Unexpected archive gate';
 END IF;
 def:=replace(left(def,start_at-1),'DECLARE used bigint;',
    'DECLARE slots integer; missing_bytes bigint; staged_count int; used bigint;');
 -- Include both copies for a full day after completion, even on a delayed retry.
 def:=replace(def,'WHERE created_at>=statement_timestamp()',
    'WHERE greatest(created_at,committed_at)>=statement_timestamp()');
 EXECUTE def||$sql$
 SELECT count(*),coalesce(sum(a.compressed_bytes*(2-(SELECT count(*) FROM storage.objects o
   WHERE o.bucket_id IN ('veo-event-archives','veo-event-archive-backups') AND o.name=a.object_path))),0)
 INTO staged_count,missing_bytes FROM app_private.veo_event_archives a WHERE a.state='staged';
 slots:=least(4,greatest(0,(650000000-used)/524288),greatest(0,(6000000-daily)/524288));
 IF staged_count=1 THEN slots:=1; END IF;
 reason:=CASE WHEN bad_size OR staged_count>1 OR used+missing_bytes>650000000
                  OR (staged_count=0 AND used+524288>650000000) THEN 'storage'
              WHEN daily>6000000 OR slots=0 THEN 'daily_limit' ELSE 'ready' END;
 RETURN jsonb_build_object('ready',reason='ready','reason',reason,'storage_bytes',used,
   'recent_pair_bytes',daily,'max_batches',CASE WHEN reason='ready' THEN slots ELSE 0 END,
   'resume_staged',staged_count=1);
END $function$$sql$;
END $patch$;

-- Admission is checked again at staging, including for old or manual clients.
CREATE FUNCTION app_private.veo_guard_archive_bytes() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE gate jsonb;
BEGIN
 PERFORM 1 FROM app_private.veo_event_archive_control WHERE singleton FOR UPDATE NOWAIT;
 gate:=public.veo_event_archive_readiness();
 IF gate->>'ready' IS DISTINCT FROM 'true' OR gate->>'resume_staged' IS DISTINCT FROM 'false'
    OR (gate->>'storage_bytes')::bigint+2*NEW.compressed_bytes>650000000
    OR (gate->>'recent_pair_bytes')::bigint+2*NEW.compressed_bytes>6000000
    OR pg_database_size(current_database())>=400000000 THEN
    RAISE EXCEPTION 'Archive allocation deferred' USING ERRCODE='55P03';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_private.veo_guard_archive_bytes() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER protect_archive_bytes BEFORE INSERT ON app_private.veo_event_archives
 FOR EACH ROW WHEN (NEW.state='staged') EXECUTE FUNCTION app_private.veo_guard_archive_bytes();

SELECT app_private.veo_growth_sample(1,pg_database_size(current_database()),statement_timestamp());
NOTIFY pgrst,'reload schema';
COMMIT;
