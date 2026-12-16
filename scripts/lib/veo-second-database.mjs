import assert from 'node:assert/strict';
import pg from 'pg';
import { assertProjectCredentials } from './database-migration-safety.mjs';
import { RESTORED_PROJECT } from './veo-restored-baseline.mjs';
import { SHARD_PROJECT } from '../../src/lib/veo-shard-history.mjs';

// Read-only audits must include both stores during an incremental migration.
export async function ownerHistoryLayout(db) {
    const {rows:[layout]}=await db.query(`SELECT to_regclass('veo_messages.history_blocks') IS NOT NULL packed,
        to_regclass('veo_messages.history_all') IS NOT NULL combined`);
    assert(layout.packed===layout.combined);
    return layout.packed ? {
        records:'veo_messages.history_all',
        bytes:"(pg_total_relation_size('veo_messages.history')+pg_total_relation_size('veo_messages.history_blocks'))"
    } : {records:'veo_messages.history',bytes:"pg_total_relation_size('veo_messages.history')"};
}
export async function requireOriginalHistory(db){
    assert((await ownerHistoryLayout(db)).records==='veo_messages.history',
        'Legacy transfers require an unpacked history owner');
}

export function secondaryClient(env=process.env) {
    const get = key => env['VEO_SHARD_02_' + key];
    assert(get('PROJECT_REF') === SHARD_PROJECT && SHARD_PROJECT !== RESTORED_PROJECT);
    const config = { SUPABASE_URL:get('SUPABASE_URL'), SUPABASE_SERVICE_ROLE_KEY:get('SECRET_KEY'),
        NEXT_PUBLIC_SUPABASE_ANON_KEY:get('PUBLISHABLE_KEY'), DATABASE_URL:get('DATABASE_URL'),
        DATABASE_POOLER_URL_5432:get('DATABASE_POOLER_URL_5432'), DATABASE_POOLER_URL_6543:get('DATABASE_POOLER_URL_6543') };
    const url = new URL(assertProjectCredentials(config,SHARD_PROJECT).connectionString);
    assert(url.hostname==='aws-1-eu-west-1.pooler.supabase.com' && url.port==='5432'
        && url.username==='postgres.'+SHARD_PROJECT && url.pathname==='/postgres' && url.password);
    return new pg.Client({ host:url.hostname, port:5432, database:'postgres', user:url.username,
        password:decodeURIComponent(url.password), ssl:{ rejectUnauthorized:true,servername:url.hostname },
        connectionTimeoutMillis:10000,query_timeout:30000,application_name:'veo_conversation_owner' });
}
