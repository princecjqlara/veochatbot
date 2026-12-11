CREATE SCHEMA pilot_control;
REVOKE ALL ON SCHEMA pilot_control FROM PUBLIC;
CREATE TABLE pilot_control.identity(instance uuid PRIMARY KEY,kind text NOT NULL CHECK(kind='veo-isolated-pilot-v1'));
CREATE FUNCTION pilot_control.check_request() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pilot_control AS $$
BEGIN
 IF current_database()<>'veo_local_pilot' OR NOT EXISTS(SELECT 1 FROM pilot_control.identity
 WHERE kind='veo-isolated-pilot-v1' AND instance::text=(current_setting('request.headers',true)::jsonb->>'x-veo-local-instance'))
 THEN RAISE EXCEPTION 'Local-test database identity differs' USING ERRCODE='42501';END IF;
END $$;
GRANT USAGE ON SCHEMA pilot_control TO service_role;
GRANT EXECUTE ON FUNCTION pilot_control.check_request() TO service_role;
CREATE FUNCTION pilot_control.contacts_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN PERFORM pg_notify('veo_local_contacts',OLD.page_id::text);END IF;
 IF TG_OP<>'DELETE' THEN PERFORM pg_notify('veo_local_contacts',NEW.page_id::text);END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER veo_local_contacts AFTER INSERT OR UPDATE OR DELETE ON public.contacts FOR EACH ROW EXECUTE FUNCTION pilot_control.contacts_changed();
