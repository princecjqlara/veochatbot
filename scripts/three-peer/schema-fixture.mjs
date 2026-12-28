// Offline reference for structural tests. Use only the reviewed table DDL
// sections, never whole migrations with workers, extensions, triggers or data.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {vector} from '@electric-sql/pglite-pgvector';
import {extractSchema} from './schema.mjs';

function section(file,start,end) {
    const sql=readFileSync(new URL('../../supabase/migrations/'+file+'.sql',import.meta.url),'utf8').replaceAll('\r','');
    const a=sql.indexOf(start),b=sql.indexOf(end,a+start.length);
    if (a<0||b<0) throw Error('Reference migration layout changed');
    return sql.slice(a,b).trim();
}

export async function migrationSchema() {
    const calendar='202612150027_veo_calendar_history';
    const ddl=[
        'CREATE SCHEMA app_private; CREATE SCHEMA veo_routing; CREATE SCHEMA extensions; CREATE EXTENSION vector WITH SCHEMA extensions;',
        section('001_initial_schema','CREATE TABLE IF NOT EXISTS users (','-- Campaigns table')
            .replaceAll('uuid_generate_v4()','gen_random_uuid()'),
        section('202609210003_chatbot_knowledge_rag','CREATE TABLE IF NOT EXISTS public.chatbot_knowledge_documents','CREATE INDEX IF NOT EXISTS idx_chatbot_knowledge_documents_page_created'),
        section('202611050010_veo_workspace','CREATE TABLE public.veo_tenants','CREATE TABLE public.veo_archive_records'),
        section('202611050012_veo_workspace_hardening','ALTER TABLE veo_payments','CREATE FUNCTION public.veo_payment_page'),
        section('202611050012_veo_workspace_hardening','CREATE UNIQUE INDEX ON veo_payments','CREATE TABLE public.veo_photo_objects'),
        section('202612020006_veo_calendar_compact_prepare','CREATE TABLE app_private.veo_calendar_messages_compact','REVOKE ALL ON app_private.veo_calendar_messages_compact'),
        section('202612150018_veo_conversation_directory','CREATE TABLE veo_routing.destinations','-- Only single-event envelopes'),
        section(calendar,'CREATE TABLE veo_routing.calendar_batches','REVOKE ALL ON veo_routing.calendar_batches'),
        section(calendar,'ALTER TABLE app_private.veo_calendar_messages_compact','CREATE FUNCTION veo_routing.protect_link'),
        section('202612270001_veo_service_orders','CREATE TABLE public.veo_service_terms','ALTER TABLE public.veo_service_terms'),
        section('202612270003_veo_video_production','CREATE TABLE public.veo_video_settings','ALTER TABLE veo_video_projects')
    ].join('\n');
    if (createHash('sha256').update(ddl).digest('hex')!=='066d8bb429e1197e4d44c70c0c9f25d8ec43ad26295df41e38f2897313d8d0ef')
        throw Error('Review changed migration DDL before running the reference fixture');
    const db=new PGlite({extensions:{vector}});
    try {
        await db.exec(ddl+'\nBEGIN READ ONLY');
        return await extractSchema(db);
    } finally {
        await db.close();
    }
}
