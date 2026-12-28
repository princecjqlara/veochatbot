-- Executed once by install.mjs in a transaction on the pinned Core database.
-- No API role may use this schema. No bearer value appears in a cron command.
CREATE SCHEMA veo_uptime;
REVOKE ALL ON SCHEMA veo_uptime FROM PUBLIC, anon, authenticated, service_role, authenticator;
CREATE EXTENSION http WITH SCHEMA veo_uptime;
CREATE TABLE veo_uptime.credential (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    key_id uuid NOT NULL,
    ciphertext bytea NOT NULL
);
CREATE TABLE veo_uptime.checks (
    task text PRIMARY KEY CHECK (task IN ('database-health','event-archives')),
    attempted_at timestamptz,
    succeeded_at timestamptz,
    state text NOT NULL DEFAULT 'waiting',
    http_status integer,
    archived_rows integer,
    batches integer,
    next_check timestamptz NOT NULL DEFAULT '-infinity'
);
REVOKE ALL ON ALL TABLES IN SCHEMA veo_uptime FROM PUBLIC, anon, authenticated, service_role, authenticator;
INSERT INTO veo_uptime.checks(task) VALUES ('database-health'),('event-archives');

CREATE FUNCTION veo_uptime.tick() RETURNS void
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, veo_uptime, pg_temp
SET lock_timeout = '750ms' SET jit = off AS $$
DECLARE
    bearer text;
    route text;
    code integer;
    body jsonb;
    outcome text;
    previous text;
    success boolean;
    due timestamptz;
    measured timestamptz;
    archive_ready boolean;
    next_lease timestamptz;
BEGIN
    IF current_user <> 'postgres' OR NOT pg_try_advisory_xact_lock(hashtext('veo-storage-watch-v1')) THEN RETURN; END IF;
    SELECT extensions.pgp_sym_decrypt(c.ciphertext, v.decrypted_secret) INTO STRICT bearer
    FROM veo_uptime.credential c JOIN vault.decrypted_secrets v ON v.id=c.key_id;
    IF bearer IS NULL OR bearer ~ '[[:cntrl:]]' THEN RAISE EXCEPTION 'Storage authorization unavailable'; END IF;
    PERFORM veo_uptime.http_reset_curlopt();
    PERFORM veo_uptime.http_set_curlopt('CURLOPT_CONNECTTIMEOUT_MS','4000');
    FOREACH route IN ARRAY ARRAY['database-health','event-archives'] LOOP
        SELECT state,next_check INTO STRICT previous,due FROM veo_uptime.checks WHERE task=route;
        IF route='event-archives' THEN
            IF due>clock_timestamp() OR archive_ready IS NOT TRUE THEN RETURN; END IF;
            SELECT greatest(next_run_at,lease_until) INTO STRICT next_lease
            FROM app_private.veo_event_archive_control WHERE singleton;
            IF next_lease>clock_timestamp() THEN RETURN; END IF;
        END IF;
        code:=NULL; body:=NULL; success:=false; outcome:='request_failed';
        BEGIN
            PERFORM veo_uptime.http_set_curlopt('CURLOPT_TIMEOUT_MS',
                CASE WHEN route='database-health' THEN '18000' ELSE '49000' END);
            SELECT h.status, CASE WHEN h.status=200 THEN h.content::jsonb END INTO STRICT code,body
            FROM veo_uptime.http(('GET','https://veoworkspace2.vercel.app/api/cron/'||route,
                ARRAY[veo_uptime.http_header('Authorization','Bearer '||bearer)],NULL,NULL)::veo_uptime.http_request) h;
            IF code=200 AND route='database-health' THEN
                measured:=(body#>>'{growth,owner_checked_at}')::timestamptz;
                success:=coalesce(body @> '{"ok":true,"metrics_fresh":true,"resource_metrics_fresh":true,"growth":{"owner_fresh":true}}'
                    AND measured BETWEEN clock_timestamp()-interval '90 seconds' AND clock_timestamp()+interval '10 seconds',false);
                archive_ready:=success AND body @> '{"maintenance_healthy":true,"optional_work_paused":false,"resource_pressure":false}';
                outcome:=CASE WHEN NOT success THEN 'stale'
                    WHEN archive_ready IS NOT TRUE OR body->>'status' IN ('critical','unknown') THEN 'paused'
                    WHEN body->>'status'='warning' OR body#>>'{growth,pause_imports}'='true'
                      OR body#>>'{growth,core,week_at_risk}'='true' OR body#>>'{growth,owner,week_at_risk}'='true'
                      THEN 'capacity_warning' ELSE 'healthy' END;
            ELSIF code=200 AND route='event-archives' THEN
                success:=coalesce(jsonb_typeof(body->'archived_rows')='number'
                    AND jsonb_typeof(body->'batches')='number'
                    AND (body->>'archived_rows')::integer BETWEEN 0 AND 1000
                    AND (body->>'batches')::integer BETWEEN 0 AND 4,false);
                outcome:=CASE WHEN body->>'skipped'='disabled' THEN 'disabled'
                    WHEN NOT success THEN 'invalid_response'
                    WHEN body->>'deferred'='true' OR body ? 'skipped' THEN 'deferred'
                    WHEN (body->>'batches')::integer>0 THEN 'verified' ELSE 'idle' END;
            END IF;
        EXCEPTION WHEN OTHERS THEN
            success:=false; body:=NULL; outcome:='request_failed';
            IF route='database-health' THEN archive_ready:=false; END IF;
        END;
        UPDATE veo_uptime.checks SET attempted_at=clock_timestamp(),
            succeeded_at=CASE WHEN success THEN clock_timestamp() ELSE succeeded_at END,
            state=outcome,http_status=code,
            archived_rows=CASE WHEN success AND route='event-archives' THEN (body->>'archived_rows')::integer END,
            batches=CASE WHEN success AND route='event-archives' THEN (body->>'batches')::integer END,
            next_check=CASE WHEN route='database-health' THEN '-infinity'::timestamptz
                ELSE date_trunc('minute',statement_timestamp())+interval '1 hour' END
        WHERE task=route;
        IF outcome<>previous AND outcome NOT IN ('healthy','verified','idle') THEN
            RAISE WARNING 'VEO storage % changed to %',route,outcome;
        END IF;
    END LOOP;
END $$;
REVOKE ALL ON FUNCTION veo_uptime.tick() FROM PUBLIC, anon, authenticated, service_role, authenticator;
