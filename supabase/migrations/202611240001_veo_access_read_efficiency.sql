BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='8s';

-- Successful live scopes already include the suspension check. Keep the
-- canonical permission function; only denied scopes need the detailed reason.
-- Replace the body in place to preserve its OID, owner, grants and settings.
DO $migration$
DECLARE source text;definition text;replacement text;expected text;
BEGIN
 SELECT prosrc INTO source FROM pg_proc WHERE oid='public.veo_access_context(uuid)'::regprocedure;
 replacement:=$body$DECLARE scoped jsonb;suspended jsonb;BEGIN
 scoped:=veo_scope(p_actor);
 IF scoped IS NOT NULL THEN RETURN scoped;END IF;
 suspended:=veo_member_suspension(p_actor);
 IF suspended IS NOT NULL THEN RETURN jsonb_build_object('suspension',suspended,'user_id',p_actor);END IF;
 RETURN NULL;
END $body$;
 IF regexp_replace(source,'\s','','g')=regexp_replace(replacement,'\s','','g') THEN RETURN;END IF;
 expected:=$old$DECLARE suspended jsonb;BEGIN
 suspended:=veo_member_suspension(p_actor);
 IF suspended IS NOT NULL THEN RETURN jsonb_build_object('suspension',suspended,'user_id',p_actor);END IF;
 RETURN veo_scope(p_actor);
END $old$;
 IF regexp_replace(source,'\s','','g')<>regexp_replace(expected,'\s','','g') THEN
  RAISE EXCEPTION 'Unexpected access context implementation; preserve it for review';
 END IF;
 definition:=pg_get_functiondef('public.veo_access_context(uuid)'::regprocedure);
 EXECUTE replace(definition,source,replacement);
END $migration$;

INSERT INTO app_private.schema_migrations(version,description)
VALUES('202611240001','Avoid a duplicate suspension read on successful canonical workspace access')
ON CONFLICT(version) DO NOTHING;
-- No PostgREST reload is needed: the existing function signature is unchanged.
COMMIT;
