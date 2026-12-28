BEGIN;
SET LOCAL lock_timeout='500ms';
-- A stale form cannot succeed on retry. Preserve the function's signature and ACL.
DO $fix$
DECLARE
    definition text:=pg_get_functiondef('public.veo_store_studio_connection(uuid,uuid,integer,text,text)'::regprocedure);
    previous text:='ERRCODE=''40001''';
BEGIN
    IF strpos(definition,previous)=0 THEN RAISE EXCEPTION 'Unexpected Studio revision check'; END IF;
    EXECUTE replace(definition,previous,'ERRCODE=''PT409''');
END $fix$;
COMMIT;
