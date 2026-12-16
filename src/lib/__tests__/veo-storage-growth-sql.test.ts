import {beforeAll,afterAll,it,expect} from 'vitest';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';

let db:PGlite;
const migration=(name:string)=>readFileSync('supabase/migrations/'+name+'.sql','utf8').replaceAll('\r\n','\n');
const row=async(sql:string)=>(await db.query<any>(sql)).rows[0];
const gate=async()=>(await row('SELECT public.veo_event_archive_readiness() g')).g;
beforeAll(async()=>{
    db=await PGlite.create();
    await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
        CREATE SCHEMA app_private;CREATE SCHEMA storage;CREATE SCHEMA veo_routing;
        CREATE TABLE app_private.schema_migrations(version text,description text);
        CREATE TABLE app_private.veo_storage_state(maintenance_at timestamptz);
        CREATE TABLE veo_routing.calendar_batches(n int);
        INSERT INTO veo_routing.calendar_batches VALUES(1);
        CREATE FUNCTION public.veo_storage_status() RETURNS jsonb LANGUAGE plpgsql AS $$
        DECLARE result jsonb:='{"database_bytes":280000000,"optional_work_paused":false}';
        BEGIN RETURN result||jsonb_build_object('resource_metrics_fresh',true); END $$;
        CREATE FUNCTION public.veo_record_storage_metrics(p_metrics jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
        BEGIN RETURN veo_storage_status(); END $$;
        CREATE TABLE conversation_export_jobs(status text);
        CREATE TABLE storage.buckets(id text,public boolean);
        INSERT INTO storage.buckets VALUES('veo-event-archives',false),('veo-event-archive-backups',false);
        CREATE TABLE storage.objects(name text,bucket_id text,metadata jsonb);
        CREATE TABLE app_private.veo_event_archives(archive_number int,state text,object_path text,
            compressed_bytes int,created_at timestamptz,committed_at timestamptz);
        CREATE TABLE app_private.veo_event_archive_control(singleton boolean,enabled boolean,backup_verified_at timestamptz);
        INSERT INTO app_private.veo_event_archive_control VALUES(true,true,now());
        CREATE TABLE app_private.veo_history_reports(archive_number int);
        CREATE FUNCTION public.veo_event_archive_commit(uuid,uuid,text[],text,text) RETURNS void LANGUAGE plpgsql AS $$
        BEGIN /* app_private.veo_project_history(m.archive_number,p_lines) */ RETURN; END $$;`);
    await db.exec(migration('202612150010_veo_event_archive_readiness'));
    await db.exec(migration('202612150029_veo_storage_growth'));
},30000);
afterAll(async()=>{await db?.close();});

it('blocks optional owner writes at the threshold while preserving existing reads',async()=>{
    await db.exec(`CREATE SCHEMA veo_messages;
        CREATE TABLE veo_messages.identity(id uuid);
        INSERT INTO veo_messages.identity VALUES(gen_random_uuid());
        CREATE TABLE veo_messages.history(n int);
        CREATE TABLE veo_messages.customer_profiles(n int);
        INSERT INTO veo_messages.history VALUES(1);
        INSERT INTO veo_messages.customer_profiles VALUES(1);
        CREATE TABLE owner_fixture(bytes bigint);
        INSERT INTO owner_fixture VALUES(350000000);`);
    const sql=readFileSync('database/conversation-shards/storage.sql','utf8')
        .replaceAll('pg_database_size(current_database())','(SELECT bytes FROM public.owner_fixture)');
    await db.exec(sql);
    await expect(db.exec('INSERT INTO veo_messages.history VALUES(2)')).rejects.toMatchObject({code:'55P03'});
    await expect(db.exec('UPDATE veo_messages.customer_profiles SET n=2')).rejects.toMatchObject({code:'55P03'});
    expect(await row('SELECT n FROM veo_messages.history')).toEqual({n:1});
    expect(await row('SELECT n FROM veo_messages.customer_profiles')).toEqual({n:1});
    await db.exec('UPDATE owner_fixture SET bytes=349999999; INSERT INTO veo_messages.history VALUES(2)');
    await db.exec(`CREATE FUNCTION bump() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN UPDATE owner_fixture SET bytes=bytes+1; RETURN NEW; END $$;
        CREATE TRIGGER bump AFTER INSERT ON veo_messages.history FOR EACH ROW EXECUTE FUNCTION bump();`);
    await expect(db.exec('INSERT INTO veo_messages.history VALUES(3)')).rejects.toMatchObject({code:'55P03'});
    expect(await row('SELECT count(*)::int n FROM veo_messages.history')).toEqual({n:2});
});

it('bounds samples, measures high growth and reserves three full days',async()=>{
    await db.exec(`SELECT app_private.veo_growth_sample(1,300000000,now()-make_interval(hours=>n))
        FROM generate_series(600,1,-1) n`);
    const status=await row(`SELECT count(*)::int n,app_private.veo_growth_estimate(1,340000000) risk,
        app_private.veo_growth_estimate(2,313938225) safe,app_private.veo_growth_estimate(2,313938226) hold
        FROM app_private.veo_growth_samples WHERE shard=1`);
    expect(status.n).toBe(192);
    expect(status.risk.observed_daily_bytes).toBeGreaterThan(100000000);
    expect(status.safe.pause_growth).toBe(false);
    expect(status.hold.pause_growth).toBe(true);
});
it('requires fresh owner measurements and sufficient physical disk for imports',async()=>{
    for(const [age,free,paused] of [[0,1000000000,false],[200,1000000000,true],[0,500000000,true]]){
        const {growth}=await row(`SELECT public.veo_record_storage_metrics(jsonb_build_object('history_owner',
            jsonb_build_object('available',true,'sample_epoch',floor(extract(epoch FROM now()))::bigint-${age},
            'database_bytes',280000000,'disk_size_bytes',2000000000,'disk_available_bytes',${free}))) -> 'growth' growth`);
        expect(growth.pause_imports).toBe(paused);
    }
});
it('counts delayed commits for 24 hours, allows a final pair and rejects a second staged batch',async()=>{
    await db.exec(`INSERT INTO app_private.veo_event_archives
        SELECT n,'committed',n::text,250000,now()-interval '2 days',now() FROM generate_series(1,10) n;
        INSERT INTO app_private.veo_history_reports SELECT generate_series(1,10)`);
    expect(await gate()).toMatchObject({ready:true,max_batches:1,recent_pair_bytes:5000000});
    const stage="INSERT INTO app_private.veo_event_archives VALUES(11,'staged','next',262144,now(),null)";
    await db.exec(stage);
    expect(await gate()).toMatchObject({ready:true,max_batches:1,resume_staged:true});
    await expect(db.exec(stage)).rejects.toMatchObject({code:'55P03'});
    await db.exec(`UPDATE app_private.veo_event_archives SET state='committed',committed_at=now() WHERE archive_number=11;
        INSERT INTO app_private.veo_history_reports VALUES(11)`);
    expect(await gate()).toMatchObject({ready:false,reason:'daily_limit',max_batches:0});
    await expect(db.exec(stage)).rejects.toMatchObject({code:'55P03'});
    await db.exec("INSERT INTO storage.objects VALUES('unknown','other','{}')");
    expect(await gate()).toMatchObject({ready:false,reason:'storage'});
});
