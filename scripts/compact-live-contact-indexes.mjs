// Supervised, online index maintenance only. Preserve every table, constraint and key.
import assert from 'node:assert/strict';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
const db=maintenanceClient();
const only=['public.idx_contacts_name_trgm','public.contacts_page_id_psid_key','public.contacts_pkey',
    'public.veo_contacts_shared_covering','public.veo_event_inbox_pkey',
    'app_private.veo_calendar_compact_conversation','app_private.veo_calendar_messages_compact_pkey',
    'app_private.veo_calendar_history_time','public.veo_inquiry_history_due',
    'app_private.veo_archive_exact_event_key','app_private.veo_event_archive_keys_pkey'];
const one=async(q,p)=>(await db.query(q,p)).rows[0];
async function inspect(name){
    const r=await one(`SELECT pg_get_indexdef(indexrelid) def,indrelid,indisunique,indisprimary,
        pg_relation_filenode(indrelid) heap,pg_relation_size(indexrelid)::int bytes
        FROM pg_index WHERE indexrelid=$1::regclass AND indisvalid AND indisready AND indislive`,[name]);
    assert(r);
    return r;
}
try {
    const dense=process.argv[2]==='--pack';
    const names=process.argv.slice(dense?3:2);
    assert(names.length && names.every(n=>only.includes(n)));
    await db.connect();
    await db.query("SET statement_timeout='55s';SET lock_timeout='2s';SET maintenance_work_mem='12MB';SET max_parallel_maintenance_workers=0");
    assert((await one("select pg_try_advisory_lock(hashtext('veo-online-history')) ok")).ok);
    for (const name of names) {
        const before=await inspect(name);
        const {s,invalid}=await one('SELECT public.veo_storage_status() s,exists(select from pg_index where not indisvalid or not indisready) invalid');
        assert(!invalid&&s.maintenance_healthy&&s.metrics_fresh&&s.resource_metrics_fresh&&!s.resource_pressure);
        assert(s.disk_available_bytes>900000000+2*before.bytes&&s.resources.memory_available_bytes>120000000);
        if(dense){
            const {ok}=await one(`SELECT amname='btree' AND reloptions IS NULL ok
                FROM pg_class JOIN pg_am ON pg_am.oid=relam WHERE pg_class.oid=$1::regclass`,[name]);
            assert(ok);
            await db.query('ALTER INDEX '+name+' SET (fillfactor=96)');
        }
        try {await db.query('REINDEX INDEX CONCURRENTLY '+name);}
        finally {if(dense)await db.query('ALTER INDEX '+name+' RESET (fillfactor)');}
        const after=await inspect(name);
        assert.deepEqual({...before,bytes:0},{...after,bytes:0});
        console.log(JSON.stringify({name,saved:before.bytes-after.bytes,...await one("select pg_database_size(current_database()) bytes")}));
    }
} catch(e){console.error(e.code||e.name,e.stack?.match(/indexes.mjs:(\d+)/)?.[1]);process.exitCode=1;}
finally{await db.end();}
