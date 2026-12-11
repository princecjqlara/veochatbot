const fingerprint = alias => `encode(extensions.digest((to_jsonb(${alias})-'conversation_key')::text,'sha256'),'hex')`;
// Bounded heap-block ranges avoid random reads across the entire event heap.
// Selection locks the source rows; updates use that same tuple identity.
export const retiredLaneCleanupSql = `WITH candidates AS MATERIALIZED(
 SELECT i.ctid original_tid,i.event_key,${fingerprint('i')} original_hash,
  octet_length(i.conversation_key) routing_bytes,pg_column_size(i) row_bytes
 FROM public.veo_event_inbox i WHERE i.ctid>=$1::tid AND i.ctid<$2::tid
  AND i.status='done' AND i.payload='{}'::jsonb AND i.conversation_key IS NOT NULL
 LIMIT $3 FOR UPDATE OF i SKIP LOCKED
), updated AS(
 UPDATE public.veo_event_inbox i SET conversation_key=NULL FROM candidates c WHERE i.ctid=c.original_tid
 RETURNING i.event_key,i.conversation_key,${fingerprint('i')} current_hash,pg_column_size(i) row_bytes
)
SELECT count(*)::int normalized,coalesce(bool_and(c.original_hash=u.current_hash AND u.conversation_key IS NULL),true) preserved,
 coalesce(sum(c.routing_bytes),0)::bigint routing_bytes_removed,coalesce(sum(c.row_bytes-u.row_bytes),0)::bigint row_bytes_reduced
FROM updated u JOIN candidates c USING(event_key)`;
