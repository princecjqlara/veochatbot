BEGIN;
SET LOCAL lock_timeout='350ms';
SET LOCAL statement_timeout='4s';

-- Only for the small, measured Core corpus. Fresh installations and larger
-- knowledge stores retain their original index. Search still uses cosine
-- distance on the original embeddings, with identical page and status filters.
DO $guard$
BEGIN
 IF current_setting('veo.measured_knowledge_plan',true)='exact'
    AND (SELECT count(*) FROM public.chatbot_knowledge_chunks) BETWEEN 1 AND 504
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_stat_user_indexes s
      JOIN pg_catalog.pg_index i USING (indexrelid)
      JOIN pg_catalog.pg_opclass op ON op.oid=i.indclass[0]
      JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid
      JOIN pg_catalog.pg_am am ON am.oid=c.relam
      WHERE s.relid='public.chatbot_knowledge_chunks'::regclass
        AND s.indexrelname='idx_chatbot_knowledge_chunks_embedding'
        AND s.idx_scan=0 AND NOT i.indisunique AND NOT i.indisprimary
        AND i.indisvalid AND i.indisready AND i.indnatts=1
        AND i.indpred IS NULL AND i.indexprs IS NULL
        AND pg_get_indexdef(i.indexrelid,1,true)='embedding'
        AND am.amname='hnsw' AND op.opcname='vector_cosine_ops'
        AND op.opcnamespace='extensions'::regnamespace
    ) THEN
   DROP INDEX public.idx_chatbot_knowledge_chunks_embedding;
 END IF;
END
$guard$;
COMMIT;
