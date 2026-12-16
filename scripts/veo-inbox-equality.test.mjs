import {beforeAll,afterAll,expect,it} from 'vitest';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
const read=p=>readFileSync(p,'utf8').replaceAll('\r\n','\n');
const patch=read('scripts/sql/veo-inbox-equality.sql').replace(/^(?:BEGIN|ROLLBACK);$/gm,'');
let db;
const rows=async(sql,params)=>(await db.query(sql,params)).rows;
const isolated=async work=>{
    await db.exec('BEGIN');
    try {await work();} finally {await db.exec('ROLLBACK');}
};

beforeAll(async()=>{
    db=await PGlite.create();
    await db.exec(`CREATE SCHEMA app_private; CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE veo_tenants(id uuid PRIMARY KEY,launch_at timestamptz);
        CREATE TABLE pages(id uuid PRIMARY KEY,fb_page_id text,veo_tenant_id uuid,veo_enabled boolean);
        CREATE TABLE veo_event_inbox(event_key text PRIMARY KEY,page_id uuid,occurred_at timestamptz,payload jsonb,status text DEFAULT 'queued',attempts int DEFAULT 1);
        CREATE TABLE app_private.veo_event_archives(archive_number int PRIMARY KEY,page_id uuid,state text);
        CREATE TABLE app_private.veo_event_archive_keys(event_key bytea PRIMARY KEY,archive_number int);
        CREATE TABLE calls(txt text);
        CREATE FUNCTION veo_capture_inbound_contact(pg uuid,at timestamptz,payload jsonb) RETURNS void LANGUAGE sql AS $$
            INSERT INTO calls VALUES(payload->>'text')
        $$;
        INSERT INTO veo_tenants VALUES(md5('tenant')::uuid,'2026-11-01');
        INSERT INTO pages VALUES(md5('page')::uuid,'111',md5('tenant')::uuid,true);
        INSERT INTO veo_event_inbox(event_key,page_id) VALUES('preexisting',md5('page')::uuid);`);
    await db.exec(read('supabase/migrations/202612020002_veo_completed_event_archives.sql')
        .match(/CREATE FUNCTION app_private\.veo_archive_key\(p_key text\)[\s\S]*?END \$\$;/)[0]);
    await db.exec(read('supabase/migrations/202612030001_veo_webhook_ingest_batches.sql'));
},30000);
afterAll(async()=>{await db?.close();});

it('retains exact IDs even when two different messages have the same PostgreSQL hash',async()=>isolated(async()=>{
    await db.exec(patch);
    const keys=['40704','122335'];
    expect((await rows('SELECT hashtext($1)=hashtext($2) collision',keys))[0].collision).toBe(true);
    const event=p_key=>({p_fb_page:'111',p_key,p_at:'2026-12-01T00:00:00Z',p_payload:{text:p_key}});
    const batch=[...keys,'preexisting',keys[0]].map(event);
    for(let i=0;i<2;i++)await rows('SELECT veo_ingest_events($1)',[JSON.stringify(batch)]);
    expect(await rows('SELECT txt FROM calls ORDER BY txt')).toEqual([{txt:'122335'},{txt:'40704'}]);
    await db.exec('SET LOCAL enable_seqscan=off');
    for(const key of keys){
        const changed=await rows("UPDATE veo_event_inbox SET status='done' WHERE event_key=$1 AND attempts=1 RETURNING payload->>'text' label",[key]);
        expect(changed).toEqual([{label:key}]);
    }
    expect(await rows("INSERT INTO veo_event_inbox(event_key) VALUES('40704') ON CONFLICT DO NOTHING RETURNING event_key")).toEqual([]);
    expect(await rows('SELECT count(*)::int n FROM veo_event_inbox')).toEqual([{n:3}]);
    await expect(db.exec("INSERT INTO veo_event_inbox(event_key) VALUES('40704')")).rejects.toMatchObject({code:'23P01'});
}));
it('keeps the event key non-null',async()=>isolated(async()=>{
    await db.exec(patch);
    await expect(db.exec('INSERT INTO veo_event_inbox(event_key) VALUES(NULL)')).rejects.toMatchObject({code:'23502'});
}));
it('stops if another table depends on the inbox primary key',async()=>isolated(async()=>{
    await db.exec('CREATE TABLE linked(k text REFERENCES veo_event_inbox(event_key))');
    await expect(db.exec(patch)).rejects.toThrow('Unexpected inbox key dependency');
}));
it('retains the original primary key after a rollback',async()=>{
    expect(await rows("SELECT count(*)::int n FROM pg_constraint WHERE conrelid='veo_event_inbox'::regclass AND contype='p'")).toEqual([{n:1}]);
});
