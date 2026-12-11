BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='10s';

-- Production builds the combined index concurrently before retiring either
-- original. Fresh installations can create it here inside their transaction.
-- COVERAGE GUARD START
DO $coverage$
DECLARE name text;expected text[];actual text[];item record;
BEGIN
 IF to_regclass('public.veo_contacts_shared_covering') IS NULL AND
    (to_regclass('public.veo_calendar_contact_base') IS NULL OR to_regclass('public.idx_contacts_conversion_report') IS NULL) THEN
  RAISE EXCEPTION 'Required original or combined contact indexes unavailable';
 END IF;
 FOR name,expected IN SELECT * FROM(VALUES
  ('veo_calendar_contact_base',ARRAY['page_id','id','name','psid','pipeline_stage','pipeline_stage_updated_at','first_interaction_at']),
  ('idx_contacts_conversion_report',ARRAY['page_id','id','first_interaction_at','last_interaction_at','last_inbound_at','pipeline_stage']),
  ('veo_contacts_shared_covering',ARRAY['page_id','id','name','psid','pipeline_stage','pipeline_stage_updated_at','first_interaction_at','last_interaction_at','last_inbound_at'])
 ) choices(name,columns) LOOP
  IF to_regclass('public.'||name) IS NULL THEN CONTINUE;END IF;
  SELECT x.*,c.relam,c.relowner,c.reloptions,am.amname INTO item FROM pg_index x
   JOIN pg_class c ON c.oid=x.indexrelid JOIN pg_am am ON am.oid=c.relam WHERE x.indexrelid=to_regclass('public.'||name);
  SELECT array_agg(a.attname::text ORDER BY k.position) INTO actual FROM unnest(item.indkey::smallint[]) WITH ORDINALITY k(number,position)
   JOIN pg_attribute a ON a.attrelid=item.indrelid AND a.attnum=k.number;
  IF item.indrelid<>'public.contacts'::regclass OR item.amname<>'btree' OR item.indnkeyatts<>2
   OR actual IS DISTINCT FROM expected OR item.indnatts<>cardinality(expected)
   OR item.indisunique OR item.indisprimary OR item.indisexclusion OR item.indisreplident
   OR NOT item.indisvalid OR NOT item.indisready OR NOT item.indislive
   OR item.indpred IS NOT NULL OR item.indexprs IS NOT NULL OR item.indoption::text<>'0 0' OR item.indcollation::text<>'0 0'
   OR EXISTS(SELECT 1 FROM unnest(item.indclass::oid[]) op JOIN pg_opclass c ON c.oid=op
      WHERE NOT c.opcdefault OR c.opcintype<>'uuid'::regtype OR c.opcmethod<>item.relam)
   OR EXISTS(SELECT 1 FROM pg_constraint WHERE conindid=item.indexrelid)
   OR EXISTS(SELECT 1 FROM pg_depend WHERE refclassid='pg_class'::regclass AND refobjid=item.indexrelid AND deptype<>'a') THEN
   RAISE EXCEPTION 'Contact covering index differs from the verified definition: %',name;
  END IF;
 END LOOP;
END $coverage$;
-- COVERAGE GUARD END

CREATE INDEX IF NOT EXISTS veo_contacts_shared_covering ON public.contacts(page_id,id)
 INCLUDE(name,psid,pipeline_stage,pipeline_stage_updated_at,first_interaction_at,last_interaction_at,last_inbound_at);

DROP INDEX IF EXISTS public.veo_calendar_contact_base;
DROP INDEX IF EXISTS public.idx_contacts_conversion_report;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('202612020003','Share contact covering fields across calendar and conversion reads; retain all rows and constraints')
ON CONFLICT(version) DO NOTHING;
COMMIT;
