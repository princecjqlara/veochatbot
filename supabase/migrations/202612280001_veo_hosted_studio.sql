BEGIN;
SET LOCAL lock_timeout='1s';

ALTER TABLE veo_video_projects DROP CONSTRAINT veo_video_projects_phase_check;
ALTER TABLE veo_video_projects ADD CONSTRAINT veo_video_projects_phase_check CHECK(phase IN
 ('assign','staff','deposit','prepare','uploads','submit','rendering','failed','deliver','review',
 'clarify','balance','final','closed','stopped','copy_send','copy_review','copy_revise','inspect',
 'publish','playback','settlement','unlock','deliver_all'));
CREATE UNIQUE INDEX veo_video_one_review ON veo_video_projects((state->>'reviewId')) WHERE state ? 'reviewId';

-- A Studio project starts before the customer approves the draft.
CREATE TABLE veo_studio_commands(
 request_id text PRIMARY KEY, project_id uuid NOT NULL, action text NOT NULL, fingerprint text NOT NULL,
 job_id uuid UNIQUE, studio_id uuid, result jsonb, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz
);
CREATE INDEX veo_studio_project_commands ON veo_studio_commands(project_id,created_at);
CREATE TABLE veo_video_events(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL REFERENCES veo_video_projects(id),
 phase text NOT NULL, version integer, actor uuid, facts jsonb NOT NULL DEFAULT '{}', created_at timestamptz DEFAULT now(),
 notify boolean NOT NULL DEFAULT false, message_id bigint, reminder boolean NOT NULL DEFAULT false
);
CREATE INDEX veo_video_history ON veo_video_events(project_id,created_at);
CREATE INDEX veo_video_notice ON veo_video_events(created_at) WHERE notify AND message_id IS NULL;
ALTER TABLE veo_video_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE veo_studio_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON veo_video_events,veo_studio_commands FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON veo_studio_commands TO service_role;
GRANT SELECT ON veo_video_events TO service_role;

CREATE FUNCTION veo_video_log() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF NEW.state->>'hosted' IS DISTINCT FROM 'true' THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' OR OLD.phase<>NEW.phase OR OLD.state->'decision' IS DISTINCT FROM NEW.state->'decision'
 OR OLD.state->'held' IS DISTINCT FROM NEW.state->'held' THEN
  INSERT INTO veo_video_events(project_id,phase,version,actor,notify,facts)
   VALUES(NEW.id,NEW.phase,(NEW.state->>'version')::int,coalesce((NEW.state->'decision'->>'actor')::uuid,NEW.staff_id),
    NEW.phase IN('staff','uploads','failed','final','playback') AND NEW.staff_id IS NOT NULL,
    jsonb_strip_nulls(jsonb_build_object('scriptVersion',NEW.script_version,'approval',NEW.state->>'approvalId',
    'script',CASE WHEN TG_OP='INSERT' OR NEW.phase='copy_send' THEN NEW.script END,
    'accepted',NEW.state->>'acceptanceId','video',NEW.state->>'videoId','decision',NEW.state->'decision',
    'receipt',NEW.state->>'receipt','qaBy',NEW.state->>'qaBy','review',NEW.state->>'reviewId','held',NEW.state->'held','issue',NEW.issue)));
 END IF;
 IF NEW.phase='stopped' AND OLD.phase='assign' AND OLD.state ? 'offerId' THEN
  UPDATE veo_client_offers SET status='cancelled',ended_at=now() WHERE id=(OLD.state->>'offerId')::uuid AND status='pending';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER veo_video_log AFTER INSERT OR UPDATE ON veo_video_projects FOR EACH ROW EXECUTE FUNCTION veo_video_log();

-- Preserve the current seller. New offers use Ready time, never sales counts,
-- active project totals, team quotas or capacity weights. Acceptance stays in intake.
CREATE FUNCTION veo_hosted_offer(p_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE v veo_video_projects; c veo_client_claims; head uuid; worker uuid; offer uuid; BEGIN
 SELECT * INTO v FROM veo_video_projects WHERE id=p_id AND phase='assign' AND state->>'hosted'='true' FOR UPDATE;
 IF NOT FOUND THEN RETURN;END IF;
 SELECT s.saved_by INTO head FROM veo_video_settings s JOIN veo_accounts a ON a.user_id=s.saved_by AND a.active AND a.role='owner' AND a.tenant_id=s.tenant_id
 WHERE s.page_id=v.page_id AND s.enabled AND s.tenant_id=v.tenant_id;
 IF head IS NULL THEN RETURN;END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('veo-intake:'||v.tenant_id::text,0));
 SELECT * INTO c FROM veo_client_claims WHERE contact_id=v.contact_id AND page_id=v.page_id AND tenant_id=v.tenant_id FOR UPDATE;
 IF c.user_id IS NOT NULL AND c.released_at IS NULL THEN
  IF NOT veo_can_page(c.user_id,v.page_id) OR veo_member_suspension(c.user_id) IS NOT NULL THEN RETURN; END IF;
  UPDATE veo_video_projects SET phase='staff',staff_id=c.user_id,issue=NULL,state=state||jsonb_build_object('claimAt',c.claimed_at) WHERE id=p_id;
  RETURN;
 END IF;
 SELECT id INTO offer FROM veo_client_offers WHERE contact_id=v.contact_id AND status='pending' AND expires_at>now();
 IF offer IS NULL THEN
  SELECT r.user_id INTO worker FROM veo_intake_readiness r JOIN veo_accounts a USING(user_id)
  JOIN veo_teams t ON t.tenant_id=a.tenant_id AND t.manager_id=CASE WHEN a.role='manager' THEN a.user_id ELSE a.parent_id END
  WHERE r.tenant_id=v.tenant_id AND r.status='ready' AND r.expires_at>now() AND a.active
    AND veo_intake_can_offer(head,v.contact_id,r.user_id) AND veo_member_suspension(r.user_id) IS NULL
    AND EXISTS(SELECT FROM veo_telegram_groups g WHERE g.tenant_id=v.tenant_id AND g.active AND g.intake_enabled
      AND g.chat_id=(veo_telegram_destination(t.id,v.page_id,r.user_id)->>'chat_id')::bigint)
    AND NOT EXISTS(SELECT FROM veo_client_offers o WHERE o.offered_to=r.user_id AND o.status='pending' AND o.expires_at>now())
    AND NOT EXISTS(SELECT FROM veo_client_offers o WHERE o.contact_id=v.contact_id AND o.offered_to=r.user_id
      AND o.status IN('declined','expired') AND o.created_at>=r.updated_at)
  ORDER BY r.updated_at,r.user_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED;
  IF worker IS NOT NULL THEN
   offer:=gen_random_uuid();
   UPDATE veo_video_projects SET state=state||jsonb_build_object('offerId',offer) WHERE id=p_id;
   PERFORM veo_intake_action(head,'offer',jsonb_build_object('user_id',worker,'contact_id',v.contact_id,'request_id',offer,'reason','Video script approved'));
  END IF;
 END IF;
 UPDATE veo_video_projects SET issue=CASE WHEN offer IS NULL THEN 'Waiting for a Ready seller with a Telegram route.' ELSE 'Waiting for staff acceptance.' END,
 run_after=now()+interval '45 seconds' WHERE id=p_id;
END $$;

-- Bind a submission and queue production in the same transaction. Pending reviews
-- may lack an order until the existing ledger approves them.
ALTER FUNCTION veo_submit_deal_review(uuid,jsonb,uuid[]) RENAME TO veo_submit_deal_review_before_video;
CREATE FUNCTION veo_submit_deal_review(p_actor uuid,p_data jsonb,p_photos uuid[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp SET jit=off AS $$
DECLARE v veo_video_projects; r veo_deal_reviews; result jsonb; pid uuid:=(p_data->>'video_project_id')::uuid; BEGIN
 IF p_data->>'receipt_kind'='closed' THEN
  SELECT * INTO v FROM veo_video_projects WHERE contact_id=(p_data->>'contact_id')::uuid AND state->>'hosted'='true'
    AND phase NOT IN('closed','stopped') FOR UPDATE;
  IF v.id IS NOT NULL AND pid IS NULL AND NOT coalesce((p_data->>'independent_sale')::boolean,false) AND
     NOT EXISTS(SELECT FROM veo_deal_reviews WHERE request_id=(p_data->>'request_id')::uuid)
   THEN RAISE EXCEPTION 'Confirm video production or choose a separate sale' USING ERRCODE='23514'; END IF;
 END IF;
 IF pid IS NOT NULL THEN
  IF pid IS DISTINCT FROM v.id OR v.staff_id IS DISTINCT FROM p_actor OR v.staff_id IS DISTINCT FROM (p_data->>'seller_id')::uuid THEN
    RAISE EXCEPTION 'Refresh the video assignment' USING ERRCODE='42501';END IF;
  IF v.state->>'reviewId' IS NOT NULL AND EXISTS(SELECT FROM veo_deal_reviews WHERE id=(v.state->>'reviewId')::uuid AND request_id=(p_data->>'request_id')::uuid) THEN
    RETURN veo_deal_review_access(p_actor,(v.state->>'reviewId')::uuid)||'{"duplicate":true}'::jsonb;END IF;
  IF v.phase<>'uploads' OR v.sending_at IS NOT NULL OR v.revision IS DISTINCT FROM (p_data->>'video_revision')::int
    OR coalesce(v.state->>'approvalId','')='' OR coalesce(v.state->>'snapshot','')='' OR v.state ? 'reviewId'
    OR coalesce((v.state->>'checkedAt')::timestamptz,'epoch')<now()-interval '15 minutes'
    OR NOT EXISTS(SELECT FROM veo_video_settings WHERE page_id=v.page_id AND enabled AND tenant_id=v.tenant_id)
    OR NOT EXISTS(SELECT FROM veo_client_claims WHERE contact_id=v.contact_id AND user_id=v.staff_id
        AND page_id=v.page_id AND tenant_id=v.tenant_id AND released_at IS NULL AND claimed_at=(v.state->>'claimAt')::timestamptz FOR UPDATE)
    THEN RAISE EXCEPTION 'Recheck the approved script, assignment and uploads' USING ERRCODE='23514'; END IF;
 END IF;
 result:=veo_submit_deal_review_before_video(p_actor,p_data-'video_project_id'-'video_revision'-'independent_sale',p_photos);
 IF pid IS NULL THEN RETURN result; END IF;
 SELECT * INTO r FROM veo_deal_reviews WHERE id=(result->>'id')::uuid AND receipt_kind='closed' AND deleted_at IS NULL AND status IN ('pending','approved')
   AND request_id=(p_data->>'request_id')::uuid AND (tenant_id,page_id,contact_id,seller_id)=(v.tenant_id,v.page_id,v.contact_id,v.staff_id);
 IF NOT FOUND OR coalesce((result->>'duplicate')::boolean,false) THEN RAISE EXCEPTION 'Receipt already used or unavailable';END IF;
 UPDATE veo_video_projects SET phase='submit',request_id=gen_random_uuid(),run_after=now(),issue=NULL,
 state=state||jsonb_build_object('readyBy',p_actor,'readyAt',now(),'version',1,'reviewId',r.id) WHERE id=pid;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION veo_submit_deal_review_before_video(uuid,jsonb,uuid[]) FROM service_role;

-- Refresh eligibility at publication, independently of asynchronous approval timing.
CREATE FUNCTION veo_video_authority(p_id uuid,p_revision integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE v veo_video_projects; r veo_deal_reviews; f veo_order_facts; paid boolean:=false; BEGIN
 SELECT * INTO v FROM veo_video_projects WHERE id=p_id AND revision=p_revision AND phase NOT IN('stopped','closed')
   AND state->>'hosted'='true' AND coalesce(state->>'held','false')<>'true';
 IF NOT FOUND OR NOT EXISTS(SELECT FROM veo_client_claims WHERE user_id=v.staff_id AND contact_id=v.contact_id AND page_id=v.page_id
    AND tenant_id=v.tenant_id AND released_at IS NULL AND claimed_at=(v.state->>'claimAt')::timestamptz)
    OR NOT EXISTS(SELECT FROM veo_video_settings WHERE page_id=v.page_id AND tenant_id=v.tenant_id AND enabled)
    OR NOT veo_can_page(v.staff_id,v.page_id) OR veo_member_suspension(v.staff_id) IS NOT NULL THEN RETURN NULL; END IF;
 IF NOT v.state ? 'reviewId' THEN RETURN '{"access":true}'::jsonb; END IF;
 SELECT * INTO r FROM veo_deal_reviews WHERE id=(v.state->>'reviewId')::uuid AND deleted_at IS NULL AND receipt_kind='closed'
  AND (tenant_id,page_id,contact_id,seller_id)=(v.tenant_id,v.page_id,v.contact_id,v.staff_id);
 IF NOT FOUND OR r.status='rejected' THEN RETURN '{"cancel":true}'::jsonb;END IF;
 IF r.status<>'approved' THEN RETURN '{"access":true,"pending":true}'::jsonb;END IF;
 SELECT * INTO f FROM veo_order_facts WHERE id=r.order_id AND (v.order_id IS NULL OR v.order_id=r.order_id)
  AND (tenant_id,page_id,contact_id,seller_id)=(v.tenant_id,v.page_id,v.contact_id,v.staff_id);
 IF NOT FOUND OR NOT EXISTS(SELECT FROM veo_closed_deals WHERE id=r.closed_deal_id AND order_id=r.order_id AND voided_at IS NULL) THEN RETURN NULL; END IF;
 paid:=f.done_at IS NOT NULL AND f.total_minor-f.paid_minor<=coalesce(f.settlement_tolerance_minor,0) AND EXISTS(
 SELECT FROM veo_deal_reviews WHERE order_id=f.id AND receipt_kind='done' AND status='approved' AND deleted_at IS NULL
 AND (tenant_id,page_id,contact_id,seller_id)=(v.tenant_id,v.page_id,v.contact_id,v.staff_id));
 RETURN jsonb_build_object('access',true,'order',r.order_id,'paid',paid,'balance',greatest(0,f.total_minor-f.paid_minor),'currency',f.currency);
END $$;

-- The main queue skips idle uploads. Find only grants issued by this integration.
CREATE VIEW veo_video_stale_inputs AS
 SELECT v.* FROM veo_video_projects v
 WHERE v.state->>'hosted'='true' AND v.state ? 'grantId' AND v.sending_at IS NULL
 AND (v.phase IN ('stopped','closed') OR NOT EXISTS (
   SELECT FROM veo_client_claims c WHERE (c.contact_id,c.page_id,c.tenant_id,c.user_id)=
   (v.contact_id,v.page_id,v.tenant_id,v.staff_id) AND c.released_at IS NULL AND c.claimed_at=(v.state->>'claimAt')::timestamptz)
   OR NOT veo_can_page(v.staff_id,v.page_id) OR veo_member_suspension(v.staff_id) IS NOT NULL);
REVOKE ALL ON veo_video_stale_inputs FROM PUBLIC,anon,authenticated;
GRANT SELECT ON veo_video_stale_inputs TO service_role;

CREATE FUNCTION veo_video_notices(p_tenant uuid,p_pages uuid[],p_id uuid DEFAULT NULL,p_chat bigint DEFAULT NULL,p_ack bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result jsonb;BEGIN
 IF p_ack IS NOT NULL THEN
   UPDATE veo_video_events e SET message_id=p_ack FROM veo_video_projects v WHERE e.id=p_id AND v.id=e.project_id AND v.tenant_id=p_tenant
      AND e.notify AND (e.message_id IS NULL OR e.message_id=p_ack);
   RETURN jsonb_build_object('acknowledged',FOUND);
 END IF;
 SELECT coalesce(jsonb_agg(to_jsonb(z)),'[]') INTO result FROM (
 SELECT e.id notice_id,(d.dest->>'chat_id')::bigint chat_id,(d.dest->>'thread_id')::bigint thread_id,m.telegram_user_id,
  e.phase,e.reminder,left(v.id::text,8) ref FROM veo_video_events e JOIN veo_video_projects v ON v.id=e.project_id AND v.phase=e.phase
 JOIN veo_accounts a ON a.user_id=v.staff_id AND a.active JOIN veo_worker_mappings m ON m.user_id=a.user_id
 JOIN veo_teams t ON t.tenant_id=v.tenant_id AND t.manager_id=CASE WHEN a.role='manager' THEN a.user_id ELSE a.parent_id END
 CROSS JOIN LATERAL(SELECT veo_telegram_destination(t.id,v.page_id,v.staff_id) dest) d
 WHERE v.tenant_id=p_tenant AND v.page_id=ANY(p_pages) AND e.notify AND e.message_id IS NULL AND (p_id IS NULL OR e.id=p_id)
 AND (p_chat IS NULL OR (d.dest->>'chat_id')::bigint=p_chat) AND d.dest->>'chat_id' IS NOT NULL
 AND EXISTS(SELECT FROM veo_telegram_groups g WHERE g.tenant_id=v.tenant_id AND g.chat_id=(d.dest->>'chat_id')::bigint AND g.active AND g.intake_enabled)
 AND NOT EXISTS(SELECT FROM veo_video_events n WHERE n.project_id=v.id AND n.created_at>e.created_at)
 AND (veo_video_authority(v.id,v.revision)->>'access')::boolean
 ORDER BY e.created_at LIMIT 10) z;
 RETURN result;
END $$;
CREATE FUNCTION veo_video_reminders(p_pages uuid[]) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 INSERT INTO veo_video_events(project_id,phase,actor,notify,reminder)
 SELECT v.id,v.phase,v.staff_id,true,true FROM veo_video_projects v
 CROSS JOIN LATERAL(SELECT * FROM veo_video_events WHERE project_id=v.id ORDER BY created_at DESC LIMIT 1) e
 WHERE v.page_id=ANY(p_pages) AND v.phase IN ('staff','uploads','failed','final','playback') AND e.phase=v.phase AND e.message_id IS NOT NULL
 AND NOT e.reminder AND e.created_at<now()-interval '1 day' AND (veo_video_authority(v.id,v.revision)->>'access')::boolean
 LIMIT 10 FOR UPDATE OF v SKIP LOCKED
$$;
REVOKE ALL ON FUNCTION veo_video_log(),veo_hosted_offer(uuid),veo_submit_deal_review(uuid,jsonb,uuid[]),
 veo_video_authority(uuid,integer),veo_video_notices(uuid,uuid[],uuid,bigint,bigint),veo_video_reminders(uuid[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION veo_hosted_offer(uuid),veo_submit_deal_review(uuid,jsonb,uuid[]),
 veo_video_authority(uuid,integer),veo_video_notices(uuid,uuid[],uuid,bigint,bigint),veo_video_reminders(uuid[]) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
