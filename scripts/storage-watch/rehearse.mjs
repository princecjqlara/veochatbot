// Run only against the identified loopback test cluster. All HTTP calls are mocked.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {config,client,assertDatabase,ident} from '../local-test/common.mjs';

const c=await config(),admin=client(c,'postgres'),pilot=client(c);
const name='veo_local_restore_watch_'+randomBytes(6).toString('hex');
let created=false,db;
try {
    await pilot.connect();
    await assertDatabase(pilot,c);
    await admin.connect();
    await admin.query('CREATE DATABASE '+ident(name)+' TEMPLATE template0');
    created=true;
    await admin.query('REVOKE CONNECT ON DATABASE '+ident(name)+' FROM PUBLIC');
    db=client(c,name);
    await db.connect();
    await db.query('BEGIN');
    const sql=readFileSync(new URL('install.sql',import.meta.url),'utf8');
    const fixture=`
        CREATE SCHEMA extensions;
        CREATE EXTENSION pgcrypto SCHEMA extensions;
        CREATE SCHEMA vault;
        CREATE TABLE vault.decrypted_secrets(id uuid, decrypted_secret text);
        CREATE SCHEMA app_private;
        CREATE TABLE app_private.veo_event_archive_control(singleton boolean,next_run_at timestamptz,lease_until timestamptz);
        INSERT INTO app_private.veo_event_archive_control VALUES(true,NULL,NULL);
        CREATE TYPE veo_uptime.http_request AS (method text,uri text,headers text[],mime text,body text);
        CREATE FUNCTION veo_uptime.http_header(text,text) RETURNS text LANGUAGE sql AS 'SELECT $1';
        CREATE FUNCTION veo_uptime.http_reset_curlopt() RETURNS bool LANGUAGE sql AS 'SELECT true';
        CREATE FUNCTION veo_uptime.http_set_curlopt(text,text) RETURNS bool LANGUAGE sql AS 'SELECT true';
        CREATE TABLE veo_uptime.fixture(route text PRIMARY KEY,status integer,payload jsonb,calls int DEFAULT 0);
        CREATE FUNCTION veo_uptime.http(r veo_uptime.http_request)
        RETURNS TABLE(status integer,content text) LANGUAGE plpgsql AS $mock$
        BEGIN
          RETURN QUERY UPDATE veo_uptime.fixture f SET calls=calls+1
            WHERE r.method='GET' AND r.uri='https://veoworkspace2.vercel.app/api/cron/'||f.route
            RETURNING f.status,f.payload::text;
        END $mock$;
    `;
    assert(sql.includes('CREATE EXTENSION http WITH SCHEMA veo_uptime;'));
    await db.query(sql.replace('CREATE EXTENSION http WITH SCHEMA veo_uptime;',()=>fixture));
    await db.query(`INSERT INTO vault.decrypted_secrets VALUES(gen_random_uuid(),'test-only');
        INSERT INTO veo_uptime.credential(key_id,ciphertext)
            SELECT id,extensions.pgp_sym_encrypt('fake',decrypted_secret) FROM vault.decrypted_secrets;
        INSERT INTO veo_uptime.fixture(route,status,payload) VALUES
          ('database-health',200,'{}'),('event-archives',200,'{"archived_rows":2,"batches":1}')`);
    const healthy={ok:true,metrics_fresh:true,resource_metrics_fresh:true,maintenance_healthy:true,
        resource_pressure:false,optional_work_paused:false,status:'healthy',
        growth:{owner_fresh:true,owner_checked_at:new Date().toISOString()}};
    const check=async(change,expected,calls,code=200,archive='waiting')=>{
        await db.query("UPDATE veo_uptime.fixture SET status=$1,payload=$2 WHERE route='database-health'",[code,{...healthy,...change}]);
        await db.query('SELECT veo_uptime.tick()');
        const {rows}=await db.query('SELECT task,state,calls FROM veo_uptime.checks JOIN veo_uptime.fixture ON route=task ORDER BY task');
        assert.equal(rows[0].state,expected);
        assert.equal(rows[1].calls,calls);
        assert.equal(rows[1].state,archive);
    };
    await check({},'request_failed',0,503);
    await check({growth:{owner_fresh:false}},'stale',0);
    await check({growth:{owner_fresh:true,owner_checked_at:'2020-01-01T00:00:00Z'}},'stale',0);
    await check({resource_pressure:true},'paused',0);
    await check({optional_work_paused:true},'paused',0);
    await check({maintenance_healthy:false},'paused',0);
    await db.query("UPDATE app_private.veo_event_archive_control SET lease_until=now()+interval '2 minutes'");
    await check({},'healthy',0);
    await db.query('UPDATE app_private.veo_event_archive_control SET lease_until=NULL');
    await check({growth:{...healthy.growth,pause_imports:true}},'capacity_warning',1,200,'verified');
    await check({},'healthy',1,200,'verified');
    await db.query("UPDATE veo_uptime.checks SET next_check='-infinity'; UPDATE veo_uptime.fixture SET status=503 WHERE route='event-archives'");
    await check({},'healthy',2,200,'request_failed');
    await check({},'healthy',2,200,'request_failed');
    await db.query('ROLLBACK');
    console.log('11 isolated storage schedule checks passed.');
} finally {
    await db?.end();
    await pilot.end();
    if(created)await admin.query('DROP DATABASE '+ident(name));
    await admin.end();
}
