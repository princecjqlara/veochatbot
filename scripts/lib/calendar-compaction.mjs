import assert from 'node:assert/strict';

export const calendarPrepareFiles = [
    'supabase/migrations/202612020006_veo_calendar_compact_prepare.sql',
    'supabase/migrations/202612020007_veo_calendar_compact_compatibility.sql',
];
export const calendarFunctionNames = [
    'veo_calendar_capture_message(uuid,timestamp with time zone,jsonb)',
    'veo_calendar_outbound_inserted()', 'veo_calendar_inputs(uuid,date,date,date,uuid)',
    'veo_employee_profile_before_performance(uuid,uuid,date,date,uuid)',
];
function replaceExact(text, needle, value, occurrences = 1) {
    assert.equal(text.split(needle).length - 1, occurrences, 'Calendar integration point changed: ' + needle);
    return text.split(needle).join(value);
}
export function patchCalendarReader(definition) {
    let result = replaceExact(definition, 'veo_calendar_messages', 'app_private.veo_calendar_messages_compact', 2);
    if (definition.includes('CREATE OR REPLACE FUNCTION public.veo_calendar_inputs(')) {
        result = replaceExact(result, "r.direction='out'", 'r.outbound');
        result = replaceExact(result, "m.direction='in'", 'NOT m.outbound');
    } else {
        assert(definition.includes('CREATE OR REPLACE FUNCTION public.veo_employee_profile_before_performance('), 'Unexpected calendar reader');
        result = replaceExact(result, 'm.client_psid=o.psid', 'm.client_psid=app_private.veo_calendar_pack_psid(o.psid)');
        result = replaceExact(result, "m.direction='in'", 'NOT m.outbound');
        result = replaceExact(result, "m.direction='out'", 'm.outbound');
        result = replaceExact(result, 'e.message_id=m.message_id', 'e.message_id=app_private.veo_calendar_unpack_mid(m.message_id)');
    }
    return result;
}

export const calendarCutoverSql = `
ALTER TABLE public.veo_calendar_messages SET SCHEMA app_private;
ALTER TABLE app_private.veo_calendar_messages RENAME TO veo_calendar_messages_rollback;
REVOKE ALL ON app_private.veo_calendar_messages_rollback FROM PUBLIC,anon,authenticated,service_role;
CREATE VIEW public.veo_calendar_messages AS
 SELECT page_id,app_private.veo_calendar_unpack_mid(message_id) AS message_id,
 app_private.veo_calendar_unpack_psid(client_psid) AS client_psid,
 CASE WHEN outbound THEN 'out'::text ELSE 'in'::text END AS direction,occurred_at,
 CASE WHEN manual_source THEN 'outbound'::text ELSE 'facebook'::text END AS source
 FROM app_private.veo_calendar_messages_compact;
REVOKE ALL ON public.veo_calendar_messages FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.veo_calendar_messages TO service_role;
GRANT EXECUTE ON FUNCTION app_private.veo_calendar_unpack_mid(bytea),app_private.veo_calendar_unpack_psid(bytea) TO service_role;
CREATE TRIGGER veo_calendar_compact_view_write INSTEAD OF INSERT OR UPDATE OR DELETE ON public.veo_calendar_messages
 FOR EACH ROW EXECUTE FUNCTION app_private.veo_calendar_compact_view_write();
CREATE TRIGGER veo_calendar_compact_reverse AFTER INSERT OR UPDATE OR DELETE ON app_private.veo_calendar_messages_compact
 FOR EACH ROW EXECUTE FUNCTION app_private.veo_calendar_compact_reverse();
CREATE TRIGGER veo_calendar_compact_reverse_truncate AFTER TRUNCATE ON app_private.veo_calendar_messages_compact
 FOR EACH STATEMENT EXECUTE FUNCTION app_private.veo_calendar_compact_reverse();
ALTER TABLE app_private.veo_calendar_messages_compact ENABLE ALWAYS TRIGGER veo_calendar_compact_reverse;
ALTER TABLE app_private.veo_calendar_messages_compact ENABLE ALWAYS TRIGGER veo_calendar_compact_reverse_truncate;
UPDATE app_private.veo_calendar_compact_control SET phase='live',cutover_at=clock_timestamp() WHERE singleton;
NOTIFY pgrst,'reload schema';`;

// The permanent writer dispatcher chooses the original table after this
// transaction commits. Original-only mirror resumes maintenance of the copy.
export const calendarRollbackSql = `
DROP VIEW public.veo_calendar_messages;
DROP TRIGGER veo_calendar_compact_reverse ON app_private.veo_calendar_messages_compact;
DROP TRIGGER veo_calendar_compact_reverse_truncate ON app_private.veo_calendar_messages_compact;
ALTER TABLE app_private.veo_calendar_messages_rollback RENAME TO veo_calendar_messages;
ALTER TABLE app_private.veo_calendar_messages SET SCHEMA public;
GRANT ALL ON public.veo_calendar_messages TO service_role;
UPDATE app_private.veo_calendar_compact_control SET phase='ready',cutover_at=NULL,live_verified_at=NULL WHERE singleton;
NOTIFY pgrst,'reload schema';`;

export const calendarRetireSql = `
DROP TRIGGER veo_calendar_compact_reverse ON app_private.veo_calendar_messages_compact;
DROP TRIGGER veo_calendar_compact_reverse_truncate ON app_private.veo_calendar_messages_compact;
DROP TABLE app_private.veo_calendar_messages_rollback;
UPDATE app_private.veo_calendar_compact_control SET phase='retired',retired_at=clock_timestamp() WHERE singleton;
NOTIFY pgrst,'reload schema';`;

export const calendarReconcileLiveSql = `
WITH batch AS MATERIALIZED(
 SELECT * FROM app_private.veo_calendar_messages_rollback WHERE $1::uuid IS NULL OR (page_id,message_id)>($1::uuid,$2::text)
 ORDER BY page_id,message_id LIMIT 500
),checked AS(
 SELECT s.page_id,s.message_id,t.page_id IS NULL OR
 s.message_id IS DISTINCT FROM app_private.veo_calendar_unpack_mid(t.message_id) OR
 s.client_psid IS DISTINCT FROM app_private.veo_calendar_unpack_psid(t.client_psid) OR
 s.occurred_at IS DISTINCT FROM t.occurred_at OR (s.direction='out') IS DISTINCT FROM t.outbound OR
 (s.source='outbound') IS DISTINCT FROM t.manual_source AS mismatch
 FROM batch s LEFT JOIN app_private.veo_calendar_messages_compact t ON t.page_id=s.page_id AND t.message_id=app_private.veo_calendar_pack_mid(s.message_id)
)
SELECT count(*)::int rows,count(*) FILTER(WHERE mismatch)::int mismatches,
 (SELECT page_id FROM checked ORDER BY page_id DESC,message_id DESC LIMIT 1) last_page,
 (SELECT message_id FROM checked ORDER BY page_id DESC,message_id DESC LIMIT 1) last_mid FROM checked`;
