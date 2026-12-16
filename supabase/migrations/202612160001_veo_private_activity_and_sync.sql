BEGIN;
SET LOCAL lock_timeout = '500ms';
-- These tables are accessed from scoped server routes and maintenance functions.
ALTER TABLE public.page_activity_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.page_sync_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.page_activity_history, public.page_sync_leases FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.page_activity_history, public.page_sync_leases TO service_role;
-- Explicit client grants can survive a REVOKE FROM PUBLIC on hosted projects.
REVOKE ALL ON FUNCTION public.acquire_page_sync_lease(uuid,text,integer),
    public.release_page_sync_lease(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_page_sync_lease(uuid,text,integer),
    public.release_page_sync_lease(uuid,text) TO service_role;
COMMIT;
