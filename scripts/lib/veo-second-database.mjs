import assert from 'node:assert/strict';
import pg from 'pg';
import { assertProjectCredentials } from './database-migration-safety.mjs';
import { RESTORED_PROJECT } from './veo-restored-baseline.mjs';
import { SHARD_PROJECT } from '../../src/lib/veo-shard-history.mjs';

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
