-- Only customer-facing copy and workflow metadata belong here.
-- The Studio worker keeps all credentials and project tokens on its host.
ALTER TABLE public.chatbot_contact_states
  ADD COLUMN IF NOT EXISTS studio_review jsonb;

CREATE INDEX IF NOT EXISTS chatbot_studio_review_queue
  ON public.chatbot_contact_states (page_id, updated_at)
  WHERE status = 'active' AND studio_review->>'phase' = 'queued';
NOTIFY pgrst, 'reload schema';
