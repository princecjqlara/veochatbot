BEGIN;
SET LOCAL lock_timeout='2s';

CREATE TABLE public.veo_video_settings (
 page_id uuid PRIMARY KEY REFERENCES pages(id), tenant_id uuid NOT NULL REFERENCES veo_tenants(id),
 saved_by uuid NOT NULL REFERENCES veo_accounts(user_id), enabled boolean NOT NULL DEFAULT false,
 payment text NOT NULL CHECK(length(trim(payment)) BETWEEN 1 AND 600),
 tip text NOT NULL DEFAULT '' CHECK(length(tip)<=300)
);
CREATE TABLE public.veo_video_projects (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES veo_tenants(id), page_id uuid NOT NULL REFERENCES pages(id),
 contact_id uuid NOT NULL REFERENCES contacts(id), staff_id uuid REFERENCES veo_accounts(user_id),
 order_id uuid UNIQUE REFERENCES veo_orders(id), script text NOT NULL, script_version integer NOT NULL,
 details jsonb NOT NULL, phase text NOT NULL DEFAULT 'assign' CHECK(phase IN
 ('assign','staff','deposit','prepare','uploads',
 'submit','rendering','failed','deliver','review','clarify','balance','final','closed','stopped')),
 state jsonb NOT NULL DEFAULT '{}', request_id uuid UNIQUE, revision integer NOT NULL DEFAULT 0,
 sending_at timestamptz, issue text, run_after timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX veo_video_active ON veo_video_projects(contact_id) WHERE phase NOT IN ('closed','stopped');
CREATE INDEX veo_video_due ON veo_video_projects(page_id,run_after) WHERE sending_at IS NULL
 AND phase NOT IN ('staff','uploads','review','failed','final','closed','stopped');
ALTER TABLE veo_video_projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE veo_video_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON veo_video_settings,veo_video_projects FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON veo_video_settings,veo_video_projects TO service_role;

-- An old assignment must stop exposing briefs and Drive links as soon as
-- the live client claim is released or moved, including between worker runs.
CREATE VIEW public.veo_video_assigned_projects AS
 SELECT v.* FROM public.veo_video_projects v
 JOIN public.veo_client_claims c ON (c.contact_id,c.page_id,c.tenant_id,c.user_id)=
   (v.contact_id,v.page_id,v.tenant_id,v.staff_id)
 WHERE c.released_at IS NULL AND (v.state->>'hosted' IS DISTINCT FROM 'true' OR c.claimed_at=(v.state->>'claimAt')::timestamptz);
REVOKE ALL ON public.veo_video_assigned_projects FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.veo_video_assigned_projects TO service_role;

CREATE FUNCTION public.veo_video_stamp() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.revision:=OLD.revision+1;
 NEW.updated_at:=clock_timestamp();
 RETURN NEW;
END $$;
CREATE TRIGGER veo_video_stamp BEFORE UPDATE ON veo_video_projects FOR EACH ROW EXECUTE FUNCTION veo_video_stamp();

-- Persist the handoff with approval, before an order can advance the bot epoch.
CREATE FUNCTION public.veo_video_approved() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE r jsonb:=NEW.studio_review;
BEGIN
 IF r->>'phase'='approved' AND r->>'approvalId' IS NOT NULL AND r->>'script' IS NOT NULL
 AND OLD.status='active' AND OLD.studio_review->>'phase'='review'
 AND (r->'binding') IS NOT DISTINCT FROM (OLD.studio_review->'binding')
 AND NEW.status='stopped' AND NEW.stop_reason='details_collected' AND NEW.pause_kind='ready_for_team'
 -- chatbot_ownership advances the epoch on this stop. Match the delivered
 -- review against the active row from before that trigger ran.
 AND (r->>'epoch')::int=OLD.automation_epoch AND NEW.automation_epoch=OLD.automation_epoch+1
 AND OLD.studio_review->>'messageId' IS NOT NULL
 AND OLD.studio_review->>'id'=r->>'id' AND OLD.studio_review->>'request'=r->>'request'
 AND OLD.studio_review->>'script'=r->>'script' AND OLD.studio_review->>'version'=r->>'version'
 AND (OLD.studio_review->>'epoch')::int=OLD.automation_epoch THEN
  INSERT INTO veo_video_projects(id,tenant_id,page_id,contact_id,script,script_version,details,state)
   SELECT (r->>'id')::uuid,s.tenant_id,s.page_id,NEW.contact_id,r->>'script',(r->>'version')::integer,
    NEW.collected_details,CASE WHEN r->>'hosted'='true' THEN jsonb_build_object('hosted',true,'binding',r->'binding') ELSE '{}'::jsonb END || jsonb_build_object('approvedAt',r->>'approvedAt','approvalId',r->>'approvalId')
   FROM veo_video_settings s JOIN pages p ON p.id=s.page_id AND p.veo_tenant_id=s.tenant_id AND p.veo_enabled
   JOIN contacts c ON c.id=NEW.contact_id AND c.page_id=p.id
   WHERE s.page_id=NEW.page_id AND s.enabled ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER veo_video_approval AFTER UPDATE OF studio_review ON chatbot_contact_states
 FOR EACH ROW WHEN (NEW.studio_review->>'phase'='approved') EXECUTE FUNCTION veo_video_approved();

-- Keep the normal three-answer dispatch from taking over mid-script.
ALTER FUNCTION public.veo_intake_progress(uuid) RENAME TO veo_intake_progress_before_video;
CREATE FUNCTION public.veo_intake_progress(p_contact uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT veo_intake_progress_before_video(p_contact) || CASE WHEN EXISTS(
  SELECT FROM chatbot_contact_states c JOIN veo_video_settings s ON s.page_id=c.page_id AND s.enabled
  JOIN chatbot_configs cfg ON cfg.page_id=c.page_id AND cfg.enabled AND cfg.commercial_video_intake_enabled
  WHERE c.contact_id=p_contact AND (NOT cfg.trial_mode_enabled OR cfg.trial_contact_id=c.contact_id)
    AND ((c.status='active' AND (c.has_clear_request OR c.studio_review->>'phase' IN('queued','input','sending','review','failed')))
      OR EXISTS(SELECT FROM veo_video_projects v WHERE v.contact_id=c.contact_id AND v.phase='assign' AND (v.state->>'hosted' IS DISTINCT FROM 'true' OR NOT v.state ? 'offerId')))
 ) THEN '{"eligible":false,"awaiting_video":true}'::jsonb ELSE '{}'::jsonb END
$$;

-- Reuse the live branch, suspension and Page checks of supervisor assignment.
-- The sales bot is already stopped. Do not toggle the contact's permission.
CREATE FUNCTION public.veo_video_assign(p_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp SET jit=off SET lock_timeout='1s' AS $$
DECLARE v veo_video_projects; head uuid; worker uuid; ctx jsonb;
BEGIN
 SELECT * INTO v FROM veo_video_projects WHERE id=p_id AND phase='assign' AND state->>'hosted' IS DISTINCT FROM 'true' FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT s.saved_by INTO head FROM veo_video_settings s JOIN veo_accounts a ON a.user_id=s.saved_by
  AND a.role='owner' AND a.tenant_id=s.tenant_id WHERE s.page_id=v.page_id AND s.enabled AND s.tenant_id=v.tenant_id;
 IF head IS NULL THEN RETURN; END IF;
 PERFORM 1 FROM contacts WHERE id=v.contact_id AND page_id=v.page_id AND chatbot_enabled IS NOT FALSE
  AND pipeline_stage NOT IN('opted_out','not_qualified') FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 ctx:=veo_client_assignment_context(head,v.contact_id);
 worker:=(ctx->'owner'->>'id')::uuid;
 IF worker IS NULL THEN
  SELECT r.user_id INTO worker FROM veo_intake_readiness r
   WHERE r.tenant_id=v.tenant_id AND r.status='ready' AND r.expires_at>now()
    AND EXISTS(SELECT FROM jsonb_array_elements(ctx->'targets') t WHERE t->>'id'=r.user_id::text)
    AND NOT EXISTS(SELECT FROM veo_client_offers o WHERE o.offered_to=r.user_id AND o.status='pending' AND o.expires_at>now())
   ORDER BY r.updated_at,r.user_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED;
  IF worker IS NULL THEN
   UPDATE veo_video_projects SET issue='Waiting for available staff. Choose Ready in New clients.',run_after=now()+interval '1 minute' WHERE id=p_id;
   RETURN;
  END IF;
  INSERT INTO veo_client_claims(contact_id,tenant_id,page_id,user_id,claimed_at)
   VALUES(v.contact_id,v.tenant_id,v.page_id,worker,now())
   ON CONFLICT(contact_id) DO UPDATE SET user_id=excluded.user_id,claimed_at=now(),released_at=NULL,release_reason=NULL
   WHERE veo_client_claims.user_id IS NULL;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE veo_intake_readiness SET status='busy',updated_at=now() WHERE user_id=worker;
  UPDATE veo_client_offers SET status='cancelled',ended_at=now() WHERE status='pending' AND contact_id=v.contact_id;
  UPDATE veo_intake_dispatch SET status='accepted',last_error=NULL WHERE contact_id=v.contact_id AND status IN('waiting','offered');
 END IF;
 IF NOT EXISTS(SELECT FROM jsonb_array_elements(ctx->'targets') t WHERE t->>'id'=worker::text) THEN
  RAISE EXCEPTION 'Check current staff assignment';
 END IF;
 UPDATE veo_video_projects SET staff_id=worker,phase='staff',issue=NULL WHERE id=p_id;
 INSERT INTO veo_audit(tenant_id,actor_id,action,entity_id,after_value,reason)
 VALUES(v.tenant_id,head,'client_assignment',v.contact_id,jsonb_build_object('user_id',worker,'project_id',v.id,'method','video_auto'),'Customer approved script');
END $$;

-- The project UUID doubles as the idempotent service order request.
CREATE FUNCTION public.veo_video_order(p_actor uuid,p_id uuid,p_revision int,p_data jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp SET jit=off AS $$
DECLARE v veo_video_projects; oid uuid:=(p_data->>'order_id')::uuid;
BEGIN
 SELECT * INTO v FROM veo_video_projects WHERE id=p_id AND revision=p_revision AND phase='staff' AND state->>'hosted' IS DISTINCT FROM 'true' AND sending_at IS NULL FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM veo_client_claims cc WHERE cc.contact_id=v.contact_id AND cc.user_id=v.staff_id
    AND cc.tenant_id=v.tenant_id AND cc.page_id=v.page_id AND cc.released_at IS NULL) OR
   NOT EXISTS(SELECT 1 FROM veo_accounts a WHERE a.user_id=p_actor AND a.active AND a.tenant_id=v.tenant_id
    AND (a.user_id=v.staff_id OR a.role='owner') AND veo_can_page(p_actor,v.page_id) AND veo_member_suspension(p_actor) IS NULL)
 THEN RAISE EXCEPTION 'Refresh assignment' USING ERRCODE='42501'; END IF;
 IF oid IS NULL THEN
  oid:=(veo_issue_service_order(p_actor,p_data||jsonb_build_object('contact_id',v.contact_id,'seller_id',v.staff_id,'request_id',v.id))->>'id')::uuid;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM veo_orders WHERE id=oid AND (tenant_id,page_id,contact_id,seller_id)=(v.tenant_id,v.page_id,v.contact_id,v.staff_id))
 THEN RAISE EXCEPTION 'Wrong order' USING ERRCODE='42501'; END IF;
 UPDATE veo_video_projects SET phase='prepare',order_id=oid,issue=NULL,run_after=now() WHERE id=p_id;
END $$;
REVOKE ALL ON FUNCTION veo_video_stamp(),veo_video_approved(),veo_video_assign(uuid),veo_video_order(uuid,uuid,int,jsonb),veo_intake_progress(uuid),veo_intake_progress_before_video(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION veo_video_assign(uuid),veo_video_order(uuid,uuid,int,jsonb),veo_intake_progress(uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
