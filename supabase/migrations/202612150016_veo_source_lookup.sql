BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='8s';

-- Keep the calendar index on (page_id, first_inquiry_at, contact_id)
-- including origin_ad_id and the verified creative lookup. All current range
-- reads use those first two columns. Contact ID lookups retain the primary key.
DO $guard$
BEGIN
 LOCK TABLE public.ad_contact_sources IN SHARE MODE NOWAIT;
 IF (SELECT count(*) FROM pg_index WHERE indrelid='public.ad_contact_sources'::regclass
   AND indisvalid AND indisready AND indislive AND NOT indisunique AND NOT indisclustered
   AND NOT indisreplident AND NOT indisexclusion AND pg_get_indexdef(indexrelid) IN (
    'CREATE INDEX idx_ad_contact_sources_page_first ON public.ad_contact_sources USING btree (page_id, first_inquiry_at, origin_ad_id)',
    'CREATE INDEX idx_sources_calendar_inquiry ON public.ad_contact_sources USING btree (page_id, first_inquiry_at, contact_id) INCLUDE (origin_ad_id, inquiry_basis, attribution_status)',
    'CREATE INDEX idx_sources_conversion_report ON public.ad_contact_sources USING btree (page_id, contact_id) INCLUDE (first_inquiry_at, origin_ad_id, inquiry_basis)'
   ))<>3 OR NOT EXISTS(SELECT FROM pg_index WHERE indrelid='public.ad_contact_sources'::regclass
    AND indexrelid='public.veo_creative_first_inquiry'::regclass AND indisready AND indisvalid AND indislive
    AND pg_get_indexdef(indexrelid) LIKE '%(page_id, origin_ad_id, first_inquiry_at, contact_id) WHERE %verified_inline%')
 THEN RAISE EXCEPTION 'Unexpected attribution index layout'; END IF;
END $guard$;
DROP INDEX public.idx_ad_contact_sources_page_first;
INSERT INTO app_private.schema_migrations(version,description)
 VALUES('202612150016','Share the covered Page and inquiry date lookup for advertising reports');
COMMIT;
