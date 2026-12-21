-- Run by itself, outside a transaction. Keep the ledger entry for the
-- measured maintenance operation. Check validity after the build.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chatbot_knowledge_chunks_embedding
ON public.chatbot_knowledge_chunks USING hnsw (embedding extensions.vector_cosine_ops);
SELECT indisvalid,indisready,pg_get_indexdef(indexrelid)
FROM pg_index WHERE indexrelid='public.idx_chatbot_knowledge_chunks_embedding'::regclass;
