BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';

-- Preserve the original evidence deadline. Legacy drafts retain their current window.
ALTER TABLE public.veo_deal_review_photos ADD COLUMN evidence_expires_at timestamptz;

CREATE FUNCTION app_private.veo_draft_photo_expiry() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE deadline timestamptz;
BEGIN
 IF TG_OP='INSERT' THEN
  NEW.evidence_expires_at:=NULL;
  IF NEW.review_id IS NOT NULL THEN RETURN NEW; END IF;
 ELSIF OLD.review_id IS NOT NULL OR NEW.review_id IS NULL THEN
  RETURN NEW;
 END IF;

 SELECT expires_at INTO deadline FROM public.veo_photo_objects
 WHERE object_path=NEW.object_path AND deleted_at IS NULL FOR UPDATE;
 IF deadline IS NULL OR deadline<=clock_timestamp() THEN
  RAISE EXCEPTION 'Evidence expired or unavailable. Upload the photo again';
 END IF;
 IF TG_OP='INSERT' THEN
  NEW.evidence_expires_at:=deadline;
  UPDATE public.veo_photo_objects SET expires_at=least(deadline,NEW.created_at+interval '48 hours')
   WHERE object_path=NEW.object_path;
 ELSIF OLD.evidence_expires_at IS NOT NULL THEN
  -- A separate manual reduction must never be undone on submission.
  IF NEW.object_path IS DISTINCT FROM OLD.object_path
   OR deadline<>least(OLD.evidence_expires_at,OLD.created_at+interval '48 hours') THEN
   RAISE EXCEPTION 'Evidence changed. Upload the photo again';
  END IF;
  UPDATE public.veo_photo_objects SET expires_at=OLD.evidence_expires_at
   WHERE object_path=OLD.object_path;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_private.veo_draft_photo_expiry() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER veo_draft_photo_expiry BEFORE INSERT OR UPDATE OF review_id
 ON public.veo_deal_review_photos FOR EACH ROW EXECUTE FUNCTION app_private.veo_draft_photo_expiry();

INSERT INTO app_private.schema_migrations(version,description)
VALUES ('202612150003','Limit new deal drafts to 48 hours and preserve submitted evidence deadlines');
NOTIFY pgrst,'reload schema';
COMMIT;
